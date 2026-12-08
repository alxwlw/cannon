import * as viem from 'viem';
import { MULTI_SEND_ABI } from './abi';
import type { CapturedTx, SafeBatchStage, SafeReport, SafeTx, Stage } from './types';

/**
 * Cuts the captured transactions into stages: neighbours with the same `from` are one stage, a change of `from`
 * closes it. A stage of a Safe is `safe`, of a TimelockController `timelock`, of anything else `signer`.
 */
export function cutStages(
	txs: CapturedTx[],
	kindOf: (from: viem.Address) => 'safe' | 'timelock' | 'signer',
): Stage[] {
	const stages: Stage[] = [];
	const fromOf = (s: Stage) =>
		s.kind === 'safe' ? s.safe : s.kind === 'timelock' ? s.timelock : s.signer;
	for (const tx of txs) {
		const last = stages[stages.length - 1];
		if (last && viem.isAddressEqual(fromOf(last), tx.from)) {
			last.calls.push(tx);
			continue;
		}
		const kind = kindOf(tx.from);
		if (kind === 'safe') stages.push({ kind, safe: tx.from, calls: [tx] });
		else if (kind === 'timelock') stages.push({ kind, timelock: tx.from, calls: [tx] });
		else stages.push({ kind, signer: tx.from, calls: [tx] });
	}
	return stages;
}

/** The Safe batches of a report in stage order: the batches of the top level and the `schedule` and `execute` batches nested in a timelock stage. */
export function batchesOf(safe: Pick<SafeReport, 'stages'>): SafeBatchStage[] {
	const out: SafeBatchStage[] = [];
	for (const s of safe.stages) {
		if (s.kind === 'batch') out.push(s);
		else if (s.kind === 'timelock') {
			if (s.schedule) out.push(s.schedule);
			if (s.execute?.kind === 'batch') out.push(s.execute);
		}
	}
	return out;
}

/** Calldata of `multiSend(bytes)` for MultiSendCallOnly: each call is operation 0 (CALL) packed back to back. */
export function encodeMultiSend(
	calls: { to: viem.Address; value: bigint; data: viem.Hex }[],
): viem.Hex {
	const packed = viem.concat(
		calls.map((c) =>
			viem.encodePacked(
				['uint8', 'address', 'uint256', 'uint256', 'bytes'],
				[0, c.to, c.value, BigInt(viem.size(c.data)), c.data],
			),
		),
	);
	return viem.encodeFunctionData({
		abi: MULTI_SEND_ABI,
		functionName: 'multiSend',
		args: [packed],
	});
}

export function toSafeTx(calls: CapturedTx[], multiSend: viem.Address, nonce: bigint): SafeTx {
	for (const c of calls) {
		if (c.to === null)
			throw new Error(`step ${c.step}: a contract creation cannot be a Safe transaction`);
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
		data: encodeMultiSend(
			calls.map((c) => ({ to: c.to as viem.Address, value: c.value, data: c.data })),
		),
		operation: 1,
		...gas,
	};
}

export function proposeLine(safe: viem.Address, tx: SafeTx): string {
	const op = tx.operation === 1 ? 'delegate-call' : 'call';
	return `cast safe propose ${safe} ${tx.to} --data ${tx.data} --value ${tx.value} --operation ${op} --nonce ${tx.nonce} --rpc-url "$RPC_URL"`;
}
