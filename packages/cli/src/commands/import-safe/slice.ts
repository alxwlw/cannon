import * as viem from 'viem';
import type { SafeCallRow } from '../plan/safe/types';

/** topic0 of the events a Safe emits about its own execution (Safe 1.4.1), not about its calls */
export const SAFE_OWN_EVENTS: readonly viem.Hex[] = [
	'ExecutionSuccess(bytes32,uint256)',
	'ExecutionFailure(bytes32,uint256)',
	'SafeMultiSigTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes,bytes)',
].map((signature) => viem.toEventSelector(signature));

/** topic0 of the OZ 5.x TimelockController event: `id` is topic1, `index` is topic2 */
export const CALL_EXECUTED: viem.Hex = viem.toEventSelector(
	'CallExecuted(bytes32,uint256,address,uint256,bytes)',
);

export type Sliced = { ok: true; slices: viem.Log[][] } | { ok: false; detail: string };

type LogKey = { address: string; topic0: string | null };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const topic0Of = (l: viem.Log): viem.Hex | null => l.topics[0] ?? null;

function keyOf(l: viem.Log): LogKey {
	return { address: l.address.toLowerCase(), topic0: topic0Of(l)?.toLowerCase() ?? null };
}

function matches(slice: viem.Log[], expected: LogKey[]): boolean {
	return (
		slice.length === expected.length &&
		slice.every((l, i) => {
			const k = keyOf(l);
			const e = expected[i];
			return (
				k.address === e.address.toLowerCase() && k.topic0 === (e.topic0?.toLowerCase() ?? null)
			);
		})
	);
}

/** drops the events the executing Safe emitted about itself; any other log of that address stays */
function dropOwnEvents(logs: viem.Log[], executor: viem.Address | null): viem.Log[] {
	if (!executor) return logs;
	return logs.filter((l) => {
		const t = topic0Of(l);
		return !(
			same(l.address, executor) &&
			t &&
			SAFE_OWN_EVENTS.includes(t.toLowerCase() as viem.Hex)
		);
	});
}

/** a Safe batch: the receipt logs, own events dropped, are the calls' log sequences in order, cut by count */
export function sliceBatchLogs(
	logs: viem.Log[],
	a: { safe: viem.Address; safeTxHash: viem.Hex; calls: SafeCallRow[] },
): Sliced {
	const expected: LogKey[][] = [];
	for (const [i, call] of a.calls.entries()) {
		if (!call.logs) {
			return {
				ok: false,
				detail: `plan.json has no logs for call ${i} of batch ${a.safeTxHash}: it was written by a cannon without import-safe; run cannon plan again`,
			};
		}
		expected.push(call.logs);
	}

	const own = dropOwnEvents(logs, a.safe);
	const slices: viem.Log[][] = [];
	let at = 0;
	for (const e of expected) {
		slices.push(own.slice(at, at + e.length));
		at += e.length;
	}
	if (at !== own.length || !slices.every((s, i) => matches(s, expected[i]))) {
		return {
			ok: false,
			detail: `logs of batch ${a.safeTxHash} differ from the plan: the chain state diverged from the fork`,
		};
	}
	return { ok: true, slices };
}

/** a timelock operation: the logs are cut at the timelock's own `CallExecuted(id, i)`, which belongs to no slice */
export function sliceOperationLogs(
	logs: viem.Log[],
	a: {
		timelock: viem.Address;
		id: viem.Hex;
		calls: SafeCallRow[];
		sentTo: viem.Address | null;
	},
): Sliced {
	const executor = a.sentTo && !same(a.sentTo, a.timelock) ? a.sentTo : null;
	const own = dropOwnEvents(logs, executor);

	const slices: viem.Log[][] = [];
	const indices: bigint[] = [];
	let current: viem.Log[] = [];
	for (const l of own) {
		const isBoundary =
			same(l.address, a.timelock) &&
			topic0Of(l)?.toLowerCase() === CALL_EXECUTED &&
			l.topics[1] !== undefined &&
			same(l.topics[1], a.id) &&
			l.topics[2] !== undefined;
		if (isBoundary) {
			indices.push(BigInt(l.topics[2] as viem.Hex));
			slices.push(current);
			current = [];
		} else {
			current.push(l);
		}
	}

	if (indices.length !== a.calls.length) {
		return {
			ok: false,
			detail: `logs of operation ${a.id} hold ${indices.length} CallExecuted of the timelock for ${a.calls.length} calls`,
		};
	}
	const misplaced = indices.findIndex((n, i) => n !== BigInt(i));
	if (misplaced !== -1) {
		return {
			ok: false,
			detail: `logs of operation ${a.id} hold CallExecuted out of order: position ${misplaced} has index ${indices[misplaced]}`,
		};
	}
	for (const [i, call] of a.calls.entries()) {
		if (call.logs && !matches(slices[i], call.logs)) {
			return {
				ok: false,
				detail: `logs of operation ${a.id} differ from the plan at call ${i}: the chain state diverged from the fork`,
			};
		}
	}
	return { ok: true, slices };
}
