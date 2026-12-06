import { promises as fs } from 'node:fs';
import * as viem from 'viem';
import { ChainReader, isTransportError } from '../read';
import { SAFE_ABI } from './abi';
import type { SafeInfo } from './probe';
import type { SafeTx, SignatureKind, SignatureRow } from './types';

const SIG_LEN = 65;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const GS_RE = /GS\d{3}/;

function safeFn(name: string): viem.AbiFunction {
  const fn = SAFE_ABI.find((f) => f.type === 'function' && f.name === name);
  if (!fn) throw new Error(`no ${name} in SAFE_ABI`);
  return fn as viem.AbiFunction;
}

/** The `v` byte of a 65-byte signature. */
function vOf(sig: viem.Hex): number {
  return viem.hexToNumber(viem.slice(sig, 64, 65));
}

/** `--safe-signatures`: lower-case safeTxHash → all signatures under it as one concatenated blob. Throws naming the file on bad JSON, a key that is not a 32-byte hex, a value that is not hex, an array item that is not 65 bytes, or a contract signature (v = 0) inside an array. */
export async function loadSignatures(file: string): Promise<Map<string, viem.Hex>> {
  let json: unknown;
  try {
    json = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: not a JSON file with signatures (${(e as Error).message})`);
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new Error(`${file}: expected a JSON object of safeTxHash -> signatures`);
  }
  const out = new Map<string, viem.Hex>();
  for (const [key, value] of Object.entries(json)) {
    if (!HASH_RE.test(key)) throw new Error(`${file}: key ${key} is not a 32-byte hex safeTxHash`);
    const hash = key.toLowerCase();
    if (out.has(hash)) throw new Error(`${file}: safeTxHash ${hash} appears twice (keys differ only in case)`);
    if (typeof value === 'string') {
      if (!viem.isHex(value) || value.length % 2 !== 0) throw new Error(`${file}: the value under ${key} is not hex`);
      await checkShape(file, hash as viem.Hex, value.toLowerCase() as viem.Hex);
      out.set(hash, value.toLowerCase() as viem.Hex);
    } else if (Array.isArray(value)) {
      const items = value.map((item, i) => {
        if (typeof item !== 'string' || !viem.isHex(item) || item.length % 2 !== 0) {
          throw new Error(`${file}: item ${i} under ${key} is not hex`);
        }
        if (viem.size(item) !== SIG_LEN) throw new Error(`${file}: item ${i} under ${key} is not 65 bytes`);
        if (vOf(item) === 0) {
          throw new Error(`${file}: item ${i} under ${key} is a contract signature (v = 0), give it in a string`);
        }
        return item.toLowerCase() as viem.Hex;
      });
      out.set(hash, viem.concat(items));
    } else {
      throw new Error(`${file}: the value under ${key} is neither a hex string nor an array`);
    }
  }
  return out;
}

async function checkShape(file: string, hash: viem.Hex, blob: viem.Hex): Promise<void> {
  try {
    await splitSignatures(hash, blob);
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
}

export interface ParsedSignature {
  kind: SignatureKind;
  /** recovered (ecdsa, eth_sign) or taken from r (approved, contract); null when v is none of 0, 1, 27, 28, 31, 32 */
  signer: viem.Address | null;
  /** this one signature as a blob of its own: a contract signature carries s = 65 and its dynamic part */
  single: viem.Hex;
  /** set when the dynamic part of a contract signature lies outside the blob */
  rangeError?: string;
}

async function recover(hash: viem.Hex, r: viem.Hex, s: viem.Hex, v: number): Promise<viem.Address | null> {
  try {
    return await viem.recoverAddress({ hash, signature: viem.concat([r, s, viem.numberToHex(v, { size: 1 })]) });
  } catch {
    return null;
  }
}

/**
 * Splits a blob into its signatures. A blob that cannot be cut cleanly (bytes left over outside the 65-byte slots and
 * the dynamic parts of contract signatures, a contract `s` inside the static area) is malformed input and throws,
 * naming the safeTxHash; a dynamic part that reaches beyond the blob is a row with `accepted: false` instead.
 */
export async function splitSignatures(safeTxHash: viem.Hex, blob: viem.Hex): Promise<ParsedSignature[]> {
  const total = viem.size(blob);
  const out: ParsedSignature[] = [];
  const parts: [number, number][] = [];
  // the static part ends where the first dynamic part starts
  let limit = total;
  for (let i = 0; (i + 1) * SIG_LEN <= limit; i++) {
    const chunk = viem.slice(blob, i * SIG_LEN, (i + 1) * SIG_LEN);
    const r = viem.slice(chunk, 0, 32);
    const s = viem.slice(chunk, 32, 64);
    const v = vOf(chunk);
    if (v === 0) {
      const signer = viem.getAddress(viem.slice(r, 12, 32));
      const offset = Number(viem.hexToBigInt(s));
      if (offset < (i + 1) * SIG_LEN) {
        throw new Error(
          `signatures of ${safeTxHash}: the contract signature in slot ${i} points to byte ${offset}, inside the static area`
        );
      }
      limit = Math.min(limit, offset);
      const single = (): viem.Hex | null => {
        if (offset + 32 > total) return null;
        const len = Number(viem.hexToBigInt(viem.slice(blob, offset, offset + 32)));
        if (offset + 32 + len > total) return null;
        return viem.concat([
          r,
          viem.numberToHex(SIG_LEN, { size: 32 }),
          '0x00',
          viem.slice(blob, offset, offset + 32 + len),
        ]);
      };
      const joined = single();
      if (joined) parts.push([offset, offset + viem.size(joined) - SIG_LEN]);
      out.push(
        joined
          ? { kind: 'contract', signer, single: joined }
          : { kind: 'contract', signer, single: chunk, rangeError: 'contract signature data out of range' }
      );
    } else if (v === 1) {
      out.push({ kind: 'approved', signer: viem.getAddress(viem.slice(r, 12, 32)), single: chunk });
    } else if (v === 27 || v === 28) {
      out.push({ kind: 'ecdsa', signer: await recover(safeTxHash, r, s, v), single: chunk });
    } else if (v === 31 || v === 32) {
      const signer = await recover(viem.hashMessage({ raw: safeTxHash }), r, s, v - 4);
      out.push({ kind: 'eth_sign', signer, single: chunk });
    } else {
      out.push({ kind: 'ecdsa', signer: null, single: chunk });
    }
  }
  if (out.length * SIG_LEN !== limit) {
    throw new Error(
      `signatures of ${safeTxHash}: ${limit - out.length * SIG_LEN} bytes before ${limit} fit no 65-byte signature`
    );
  }
  if (!out.some((p) => p.rangeError)) {
    // the dynamic parts must cover the rest of the blob: what is left over belongs to no signature
    let cursor = limit;
    for (const [from, to] of parts.sort((x, y) => x[0] - y[0])) {
      if (from > cursor) {
        throw new Error(
          `signatures of ${safeTxHash}: ${
            from - cursor
          } bytes at offset ${cursor} lie between dynamic parts and belong to no signature`
        );
      }
      cursor = Math.max(cursor, to);
    }
    if (cursor !== total) {
      throw new Error(`signatures of ${safeTxHash}: ${total - cursor} bytes at the end belong to no signature`);
    }
  }
  return out;
}

function verdictOf(e: unknown): string {
  const parts: string[] = [];
  for (let cur: unknown = e, depth = 0; depth < 10 && typeof cur === 'object' && cur !== null; depth++) {
    const { message, shortMessage, cause } = cur as { message?: unknown; shortMessage?: unknown; cause?: unknown };
    if (typeof shortMessage === 'string') parts.push(shortMessage);
    if (typeof message === 'string') parts.push(message);
    cur = cause;
  }
  const code = GS_RE.exec(parts.join('\n'));
  if (code) return code[0];
  const first = (parts[0] ?? 'reverted').split('\n')[0];
  return first.length > 120 ? `${first.slice(0, 117)}...` : first;
}

export async function verifyBatch(a: {
  reader: ChainReader;
  safe: SafeInfo;
  tx: SafeTx;
  safeTxHash: viem.Hex;
  blob?: viem.Hex;
}): Promise<{ signatures: SignatureRow[]; approvedOnChain: viem.Address[]; confirmations: number }> {
  const { reader, safe, tx, safeTxHash } = a;
  const isOwner = (who: viem.Address | null) => who !== null && safe.owners.some((o) => viem.isAddressEqual(o, who));
  const data = (await reader.call(safe.address, safeFn('encodeTransactionData'), [
    tx.to,
    tx.value,
    tx.data,
    tx.operation,
    tx.safeTxGas,
    tx.baseGas,
    tx.gasPrice,
    tx.gasToken,
    tx.refundReceiver,
    tx.nonce,
  ])) as viem.Hex;

  const confirmed = new Set<string>();
  const signatures: SignatureRow[] = [];
  for (const sig of a.blob ? await splitSignatures(safeTxHash, a.blob) : []) {
    const row: SignatureRow = {
      safeTxHash,
      signer: sig.signer,
      kind: sig.kind,
      owner: isOwner(sig.signer),
      accepted: false,
    };
    if (sig.rangeError) {
      row.error = sig.rangeError;
    } else {
      try {
        await reader.call(safe.address, safeFn('checkNSignatures'), [safeTxHash, data, sig.single, 1n]);
        row.accepted = true;
      } catch (e) {
        if (isTransportError(e)) throw e;
        row.error = verdictOf(e);
      }
    }
    if (row.accepted && sig.signer) confirmed.add(sig.signer.toLowerCase());
    signatures.push(row);
  }

  const approvedOnChain: viem.Address[] = [];
  for (const owner of safe.owners) {
    const approved = (await reader.call(safe.address, safeFn('approvedHashes'), [owner, safeTxHash])) as bigint;
    if (approved !== 0n) {
      approvedOnChain.push(owner);
      confirmed.add(owner.toLowerCase());
    }
  }
  return { signatures, approvedOnChain, confirmations: confirmed.size };
}
