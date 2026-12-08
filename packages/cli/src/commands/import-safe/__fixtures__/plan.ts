import * as viem from 'viem';
import { toSafeTx } from '../../plan/safe/batch';
import { safeTxHashes } from '../../plan/safe/hash';
import {
	executeCallData,
	operationId,
	operationOf,
	scheduleCallData,
} from '../../plan/safe/timelock';
import type {
	SafeBatchStage,
	SafeCallRow,
	SafeReport,
	TimelockStage,
	TimelockState,
} from '../../plan/safe/types';
import type { PlanReport } from '../../plan/types';

export const CHAIN_ID = 31337;
export const PKG = 'flow:1.0.0@main';
const addr = (n: number): viem.Address => viem.getAddress(`0x${n.toString(16).padStart(40, '0')}`);
export const SAFE_A = addr(0xa01);
export const SAFE_B = addr(0xa02);
export const TIMELOCK = addr(0x71c0);
export const TARGET = addr(0xc01);
export const MULTISEND_141 = viem.getAddress('0x9641d764fc13c8B624c04430C7356C1C7C8102e2');

export function row(
	step: string,
	to: viem.Address | null,
	data: viem.Hex,
	logs?: SafeCallRow['logs'],
): SafeCallRow {
	const r: SafeCallRow = { step, to, value: '0', data };
	if (logs) r.logs = logs;
	return r;
}

function captured(calls: SafeCallRow[]) {
	return calls.map((c) => ({
		step: c.step,
		from: viem.zeroAddress,
		to: viem.getAddress(c.to as string),
		value: BigInt(c.value),
		data: c.data as viem.Hex,
	}));
}

/** A consistent batch: the transaction by `toSafeTx`, the hashes by `safeTxHashes`. Signatures and propose are empty. */
export function batchStage(
	safe: viem.Address,
	nonce: bigint,
	calls: SafeCallRow[],
): SafeBatchStage {
	const tx = toSafeTx(
		captured(calls),
		calls.length === 1 ? viem.zeroAddress : MULTISEND_141,
		nonce,
	);
	const h = safeTxHashes({ chainId: CHAIN_ID, safe, tx });
	return {
		kind: 'batch',
		safe,
		nonce: nonce.toString(),
		calls,
		tx: {
			to: tx.to,
			value: tx.value.toString(),
			data: tx.data,
			operation: tx.operation,
			safeTxGas: '0',
			baseGas: '0',
			gasPrice: '0',
			gasToken: tx.gasToken,
			refundReceiver: tx.refundReceiver,
			nonce: nonce.toString(),
		},
		domainHash: h.domainHash,
		messageHash: h.messageHash,
		safeTxHash: h.safeTxHash,
		signatures: [],
		approvedOnChain: [],
		confirmations: 0,
		threshold: 1,
		propose: '',
	};
}

/** `schedule` (when unscheduled) and `execute` are built by the state, as phase 13 does; `send` makes a cast send. */
export function timelockStage(a: {
	timelock: viem.Address;
	calls: SafeCallRow[];
	salt: viem.Hex;
	state: TimelockState;
	minDelay: string;
	safe: viem.Address;
	scheduleNonce?: bigint;
	executeNonce?: bigint;
	send?: boolean;
}): TimelockStage {
	const op = operationOf(captured(a.calls), a.salt);
	const step = a.calls[0].step;
	const nested = (nonce: bigint, data: viem.Hex) =>
		batchStage(a.safe, nonce, [row(step, a.timelock, data)]);
	return {
		kind: 'timelock',
		timelock: a.timelock,
		minDelay: a.minDelay,
		id: operationId(op),
		salt: a.salt,
		predecessor: op.predecessor,
		calls: a.calls,
		state: a.state,
		readyAt: a.state === 'done' ? null : '1000',
		schedule:
			a.state === 'unscheduled'
				? nested(a.scheduleNonce ?? 0n, scheduleCallData(op, BigInt(a.minDelay)))
				: null,
		execute:
			a.state === 'done'
				? null
				: a.send
					? { kind: 'send', command: 'cast send' }
					: nested(a.executeNonce ?? 1n, executeCallData(op)),
	};
}

export function planFile(stages: SafeReport['stages']): PlanReport {
	const safe = (address: viem.Address) => ({
		address,
		version: '1.4.1' as const,
		threshold: 1,
		owners: [],
		nonce: '0',
		multiSend: MULTISEND_141 as string,
	});
	return {
		version: 1,
		package: PKG,
		chainId: CHAIN_ID,
		block: '123',
		mode: 'record',
		generatedAt: '2026-12-08T00:00:00.000Z',
		summary: {},
		steps: [],
		pending: [],
		safe: {
			safes: [safe(SAFE_A), safe(SAFE_B)],
			stages,
			unknownSignatures: [],
			errors: [],
			partialRecord: false,
		},
	};
}
