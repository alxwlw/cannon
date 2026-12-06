import * as viem from 'viem';
import { ChainReader, isTransportError } from '../read';
import { SAFE_ABI, multiSendCandidates } from './abi';
import type { SafeTx, SafeVersion } from './types';

export interface SafeInfo {
  address: viem.Address;
  version: SafeVersion;
  threshold: number;
  owners: viem.Address[];
  nonce: bigint;
  domainSeparator: viem.Hex;
}

const SUPPORTED: SafeVersion[] = ['1.3.0', '1.4.1'];

function safeFn(name: string): viem.AbiFunction {
  const fn = SAFE_ABI.find((f) => f.type === 'function' && f.name === name);
  if (!fn) throw new Error(`no ${name} in SAFE_ABI`);
  return fn as viem.AbiFunction;
}

/** `null`: no code, or `VERSION()` fails without a transport error. Throws on a Safe whose version is not supported and on a transport error. */
export async function probeSafe(reader: ChainReader, address: viem.Address): Promise<SafeInfo | null> {
  if (!(await reader.getCode(address))) return null;
  let version: unknown;
  try {
    version = await reader.call(address, safeFn('VERSION'), []);
  } catch (e) {
    if (isTransportError(e)) throw e;
    return null;
  }
  if (typeof version !== 'string') return null;
  if (!SUPPORTED.includes(version as SafeVersion)) {
    throw new Error(
      `${address} is a Safe of version ${version}; the plan supports Safe ${SUPPORTED[0]} and ${SUPPORTED[1]}`
    );
  }
  const [threshold, owners, nonce, domainSeparator] = await Promise.all([
    reader.call(address, safeFn('getThreshold'), []),
    reader.call(address, safeFn('getOwners'), []),
    reader.call(address, safeFn('nonce'), []),
    reader.call(address, safeFn('domainSeparator'), []),
  ]);
  return {
    address,
    version: version as SafeVersion,
    threshold: Number(threshold as bigint),
    owners: [...(owners as viem.Address[])],
    nonce: nonce as bigint,
    domainSeparator: domainSeparator as viem.Hex,
  };
}

/** The first candidate (or the override) with code at the pinned block; throws naming the address(es) otherwise. */
export async function resolveMultiSend(
  reader: ChainReader,
  version: SafeVersion,
  override?: viem.Address
): Promise<viem.Address> {
  const candidates = override ? [override] : multiSendCandidates(version);
  for (const candidate of candidates) {
    if (await reader.getCode(candidate)) return candidate;
  }
  throw new Error(
    `no MultiSendCallOnly code at ${candidates.join(' or ')} at block ${
      reader.blockNumber
    }; pass its address with --safe-multisend`
  );
}

/** `getTransactionHash(...)` of the Safe itself. */
export async function onChainSafeTxHash(reader: ChainReader, safe: viem.Address, tx: SafeTx): Promise<viem.Hex> {
  return (await reader.call(safe, safeFn('getTransactionHash'), [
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
}
