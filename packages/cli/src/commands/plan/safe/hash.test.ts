import * as viem from 'viem';
import { DOMAIN_SEPARATOR_TYPEHASH, SAFE_TX_TYPEHASH } from './abi';
import { safeTxHashes } from './hash';
import type { SafeTx } from './types';

const safe: viem.Address = '0x41675C099F32341bf84BFc5382aF534df5C7461a';
const A: viem.Address = '0x0000000000000000000000000000000000000c01';

const base = {
  safeTxGas: 0n,
  baseGas: 0n,
  gasPrice: 0n,
  gasToken: viem.zeroAddress,
  refundReceiver: viem.zeroAddress,
};

describe('safeTxHashes', () => {
  it.each<[string, SafeTx]>([
    ['a call', { ...base, to: A, value: 7n, data: '0xabcd', operation: 0, nonce: 3n }],
    ['a delegate call', { ...base, to: A, value: 0n, data: '0x12345678aa', operation: 1, nonce: 11n }],
  ])("equals Safe's EIP-712 encoding for %s", (_name, tx) => {
    const domainHash = viem.keccak256(
      viem.encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
        [DOMAIN_SEPARATOR_TYPEHASH, 13370n, safe]
      )
    );
    const messageHash = viem.keccak256(
      viem.encodeAbiParameters(
        [
          'bytes32',
          'address',
          'uint256',
          'bytes32',
          'uint8',
          'uint256',
          'uint256',
          'uint256',
          'address',
          'address',
          'uint256',
        ].map((type) => ({ type })),
        [
          SAFE_TX_TYPEHASH,
          tx.to,
          tx.value,
          viem.keccak256(tx.data),
          tx.operation,
          0n,
          0n,
          0n,
          viem.zeroAddress,
          viem.zeroAddress,
          tx.nonce,
        ]
      )
    );
    const safeTxHash = viem.keccak256(viem.concat(['0x1901', domainHash, messageHash]));
    expect(safeTxHashes({ chainId: 13370, safe, tx })).toEqual({ domainHash, messageHash, safeTxHash });
  });
});
