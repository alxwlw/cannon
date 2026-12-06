import * as viem from 'viem';
import type { SafeHashes, SafeTx } from './types';

const DOMAIN_TYPES: Record<string, { name: string; type: string }[]> = {
  EIP712Domain: [
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
} as const;

const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
    { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' },
    { name: 'baseGas', type: 'uint256' },
    { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' },
    { name: 'refundReceiver', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

/** The EIP-712 hashes of a SafeTx of a Safe 1.3.0 / 1.4.1 (domain has no name and version). */
export function safeTxHashes(a: { chainId: number; safe: viem.Address; tx: SafeTx }): SafeHashes {
  const domain = { chainId: a.chainId, verifyingContract: a.safe };
  return {
    domainHash: viem.hashDomain({ domain, types: DOMAIN_TYPES }),
    messageHash: viem.hashStruct({ data: { ...a.tx }, primaryType: 'SafeTx', types: SAFE_TX_TYPES }),
    safeTxHash: viem.hashTypedData({ domain, types: SAFE_TX_TYPES, primaryType: 'SafeTx', message: a.tx }),
  };
}
