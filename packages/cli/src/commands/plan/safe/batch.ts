import * as viem from 'viem';
import { MULTI_SEND_ABI } from './abi';
import type { CapturedTx, SafeTx, Stage } from './types';

/**
 * Cuts the captured transactions into stages: neighbours with the same `from` are one stage, a change of `from`
 * closes it. A stage of a Safe is `safe`, of anything else `signer`.
 */
export function cutStages(txs: CapturedTx[], isSafe: (a: viem.Address) => boolean): Stage[] {
  const stages: Stage[] = [];
  for (const tx of txs) {
    const last = stages[stages.length - 1];
    const lastFrom = last && (last.kind === 'safe' ? last.safe : last.signer);
    if (last && lastFrom && viem.isAddressEqual(lastFrom, tx.from)) {
      last.calls.push(tx);
    } else if (isSafe(tx.from)) {
      stages.push({ kind: 'safe', safe: tx.from, calls: [tx] });
    } else {
      stages.push({ kind: 'signer', signer: tx.from, calls: [tx] });
    }
  }
  return stages;
}

/** Calldata of `multiSend(bytes)` for MultiSendCallOnly: each call is operation 0 (CALL) packed back to back. */
export function encodeMultiSend(calls: { to: viem.Address; value: bigint; data: viem.Hex }[]): viem.Hex {
  const packed = viem.concat(
    calls.map((c) =>
      viem.encodePacked(
        ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
        [0, c.to, c.value, BigInt(viem.size(c.data)), c.data]
      )
    )
  );
  return viem.encodeFunctionData({ abi: MULTI_SEND_ABI, functionName: 'multiSend', args: [packed] });
}

export function toSafeTx(calls: CapturedTx[], multiSend: viem.Address, nonce: bigint): SafeTx {
  for (const c of calls) {
    if (c.to === null) throw new Error(`step ${c.step}: a contract creation cannot be a Safe transaction`);
  }
  const gas = {
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: viem.zeroAddress,
    refundReceiver: viem.zeroAddress,
    nonce,
  };
  if (calls.length === 1) {
    const c = calls[0];
    return { to: c.to as viem.Address, value: c.value, data: c.data, operation: 0, ...gas };
  }
  return {
    to: multiSend,
    value: 0n,
    data: encodeMultiSend(calls.map((c) => ({ to: c.to as viem.Address, value: c.value, data: c.data }))),
    operation: 1,
    ...gas,
  };
}

export function proposeLine(safe: viem.Address, tx: SafeTx): string {
  const op = tx.operation === 1 ? 'delegate-call' : 'call';
  return `cast safe propose ${safe} ${tx.to} --data ${tx.data} --value ${tx.value} --operation ${op} --nonce ${tx.nonce} --rpc-url "$RPC_URL"`;
}
