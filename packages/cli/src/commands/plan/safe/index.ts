import * as viem from 'viem';
import type { ContractData, DeploymentState } from '@usecannon/builder';
import { ChainReader, isTransportError } from '../read';
import { canonicalValue } from '../value';
import { cutStages, proposeLine, toSafeTx } from './batch';
import type { Capture } from './capture';
import { safeTxHashes } from './hash';
import { SafeInfo, onChainSafeTxHash, probeSafe, resolveMultiSend } from './probe';
import { splitSignatures, verifyBatch } from './signatures';
import type { CapturedTx, SafeBatchStage, SafeCallRow, SafeReport, SignerStage } from './types';

type Errors = SafeReport['errors'];

interface Imports {
  contracts?: Record<string, ContractData>;
  imports?: Record<string, Imports>;
}

/** The name (the key in the step state) and ABI of every contract the step states record, nested `imports` included, by lower-case address. */
function abisOf(state: DeploymentState): Map<string, { name: string; abi: viem.Abi }> {
  const out = new Map<string, { name: string; abi: viem.Abi }>();
  const collect = (node: Imports) => {
    for (const [name, c] of Object.entries(node.contracts ?? {})) out.set(c.address.toLowerCase(), { name, abi: c.abi });
    for (const child of Object.values(node.imports ?? {})) collect(child);
  };
  for (const step of Object.values(state)) collect(step.artifacts as Imports);
  return out;
}

function callRow(tx: CapturedTx, abis: ReturnType<typeof abisOf>): SafeCallRow {
  const row: SafeCallRow = {
    step: tx.step,
    to: tx.to === null ? null : viem.getAddress(tx.to),
    value: tx.value.toString(),
    data: tx.data,
  };
  const known = tx.to === null ? undefined : abis.get(tx.to.toLowerCase());
  if (known) {
    const { name, abi } = known;
    row.contract = name;
    try {
      const decoded = viem.decodeFunctionData({ abi, data: tx.data });
      row.func = decoded.functionName;
      row.args = (decoded.args ?? []).map(canonicalValue);
    } catch {
      // a selector the contract does not have: the row stays undecoded
    }
  }
  return row;
}

/**
 * The `safe` section of the plan: stages of the captured sends, a batch per Safe stage with its nonce and hashes
 * checked against the Safe itself, signatures, signatures under hashes that no batch has, and errors. An error of the
 * sends or of the senders (steps 1-3) leaves no stages; a batch that fails its own check is left out and the others stay.
 */
export async function planSafe(a: {
  reader: ChainReader;
  chainId: number;
  capture: Capture;
  /** the Safe of --safe, probed by the caller */
  safe: SafeInfo;
  /** --safe-nonce: the nonce of the first batch of `safe` (the caller checked it is not below safe.nonce) */
  nonce?: bigint;
  /** --safe-multisend: MultiSendCallOnly of `safe` */
  multiSend?: viem.Address;
  /** --safe-signatures, loaded */
  signatures?: Map<string, viem.Hex>;
}): Promise<SafeReport> {
  const { reader, capture } = a;
  const errors: Errors = [];
  for (const [step, detail] of capture.failed) errors.push({ step, detail });
  for (const item of capture.unattributed) {
    const at = item.indexOf(' in ');
    const method = at < 0 ? item : item.slice(0, at);
    errors.push({
      ...(at < 0 ? {} : { step: item.slice(at + 4) }),
      detail: `${method} has no readable sender, the plan cannot attribute it to a Safe`,
    });
  }

  const safes = new Map<string, SafeInfo>([[a.safe.address.toLowerCase(), a.safe]]);
  const notSafe = new Set<string>();
  for (const tx of capture.txs) {
    const key = tx.from.toLowerCase();
    if (safes.has(key) || notSafe.has(key)) continue;
    try {
      const info = await probeSafe(reader, tx.from);
      if (info) safes.set(key, info);
      else notSafe.add(key);
    } catch (e) {
      if (isTransportError(e)) throw e;
      notSafe.add(key);
      errors.push({ step: tx.step, detail: (e as Error).message });
    }
  }
  for (const tx of capture.txs) {
    if (tx.to === null && safes.has(tx.from.toLowerCase())) {
      errors.push({ step: tx.step, detail: 'a Safe cannot deploy without create2' });
    }
  }

  const multiSends = new Map<string, viem.Address>();
  const unresolved = new Set<string>();
  const row = (info: SafeInfo): SafeReport['safes'][number] => ({
    address: info.address,
    version: info.version,
    threshold: info.threshold,
    owners: [...info.owners],
    nonce: info.nonce.toString(),
    multiSend: multiSends.get(info.address.toLowerCase()) ?? null,
    ...(unresolved.has(info.address.toLowerCase()) ? { multiSendUnresolved: true as const } : {}),
  });
  if (errors.length > 0) {
    return { safes: [row(a.safe)], stages: [], unknownSignatures: [], errors };
  }

  const abis = abisOf(capture.state);
  const stages: (SafeBatchStage | SignerStage)[] = [];
  const hashes = new Set<string>();
  const nextNonce = new Map<string, bigint>();
  const batches = cutStages(capture.txs, (addr) => safes.has(addr.toLowerCase()));
  for (const stage of batches) {
    if (stage.kind === 'signer') {
      stages.push({
        kind: 'signer',
        signer: viem.getAddress(stage.signer),
        calls: stage.calls.map((c) => callRow(c, abis)),
      });
      continue;
    }
    const key = stage.safe.toLowerCase();
    const info = safes.get(key) as SafeInfo;
    const isMain = key === a.safe.address.toLowerCase();
    const nonce = nextNonce.get(key) ?? (isMain ? a.nonce ?? info.nonce : info.nonce);
    nextNonce.set(key, nonce + 1n);
    const step = [...new Set(stage.calls.map((c) => c.step))].join(', ');

    let multiSend: viem.Address = viem.zeroAddress;
    if (stage.calls.length > 1) {
      try {
        multiSend = await resolveMultiSend(reader, info.version, isMain ? a.multiSend : undefined);
      } catch (e) {
        errors.push({ step, detail: (e as Error).message });
        unresolved.add(key);
        continue;
      }
      multiSends.set(key, multiSend);
    }
    const tx = toSafeTx(stage.calls, multiSend, nonce);
    const h = safeTxHashes({ chainId: a.chainId, safe: info.address, tx });
    hashes.add(h.safeTxHash.toLowerCase());
    const onChain = await onChainSafeTxHash(reader, info.address, tx);
    if (h.domainHash.toLowerCase() !== info.domainSeparator.toLowerCase()) {
      errors.push({
        step,
        detail: `domain hash ${h.domainHash} differs from the domainSeparator ${info.domainSeparator} of Safe ${info.address}`,
      });
      continue;
    }
    if (h.safeTxHash.toLowerCase() !== onChain.toLowerCase()) {
      errors.push({
        step,
        detail: `safeTxHash ${h.safeTxHash} differs from getTransactionHash ${onChain} of Safe ${info.address}`,
      });
      continue;
    }
    const verified = await verifyBatch({
      reader,
      safe: info,
      tx,
      safeTxHash: h.safeTxHash,
      blob: a.signatures?.get(h.safeTxHash.toLowerCase()),
    });
    stages.push({
      kind: 'batch',
      safe: info.address,
      nonce: nonce.toString(),
      calls: stage.calls.map((c) => callRow(c, abis)),
      tx: {
        to: viem.getAddress(tx.to),
        value: tx.value.toString(),
        data: tx.data,
        operation: tx.operation,
        safeTxGas: tx.safeTxGas.toString(),
        baseGas: tx.baseGas.toString(),
        gasPrice: tx.gasPrice.toString(),
        gasToken: tx.gasToken,
        refundReceiver: tx.refundReceiver,
        nonce: tx.nonce.toString(),
      },
      domainHash: h.domainHash,
      messageHash: h.messageHash,
      safeTxHash: h.safeTxHash,
      signatures: verified.signatures,
      approvedOnChain: verified.approvedOnChain.map((o) => viem.getAddress(o)),
      confirmations: verified.confirmations,
      threshold: info.threshold,
      propose: proposeLine(info.address, tx),
    });
  }

  const ownerSet = new Set([...safes.values()].flatMap((s) => s.owners.map((o) => o.toLowerCase())));
  const unknownSignatures: SafeReport['unknownSignatures'] = [];
  for (const [hash, blob] of a.signatures ?? []) {
    if (hashes.has(hash.toLowerCase())) continue;
    for (const sig of await splitSignatures(hash as viem.Hex, blob)) {
      unknownSignatures.push({
        safeTxHash: hash,
        signer: sig.signer,
        kind: sig.kind,
        owner: sig.signer !== null && ownerSet.has(sig.signer.toLowerCase()),
        accepted: false,
        error: 'no batch of this plan has this safeTxHash',
      });
    }
  }

  return {
    safes: [...safes.values()].map(row),
    stages,
    unknownSignatures,
    errors,
  };
}
