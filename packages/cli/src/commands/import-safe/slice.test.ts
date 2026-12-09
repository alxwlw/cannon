import * as viem from 'viem';
import SafeL2Artifact from '@safe-global/safe-contracts/build/artifacts/contracts/SafeL2.sol/SafeL2.json';
import type { SafeCallRow } from '../plan/safe/types';
import { CALL_EXECUTED, SAFE_OWN_EVENTS, sliceBatchLogs, sliceOperationLogs } from './slice';

const addr = (n: number): viem.Address => viem.getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const SAFE = addr(0xa01);
const NESTED = addr(0xa02);
const TIMELOCK = addr(0x71c0);
const A = addr(0xc01);
const B = addr(0xc02);
const T = viem.keccak256('0x01');
const U = viem.keccak256('0x02');
const HASH = viem.keccak256('0x03');
const ID = viem.keccak256('0x04');
const OTHER_ID = viem.keccak256('0x05');

const [SUCCESS, FAILURE, MULTISIG] = SAFE_OWN_EVENTS;

function log(address: viem.Address, topics: viem.Hex[], data: viem.Hex = '0x'): viem.Log {
	return { address, topics, data } as viem.Log;
}

const index = (i: number) => viem.pad(viem.toHex(i), { size: 32 });
const executed = (i: number, id = ID, timelock = TIMELOCK) =>
	log(timelock, [CALL_EXECUTED, id, index(i)]);

function call(logs?: { address: string; topic0: string | null }[]): SafeCallRow {
	const c: SafeCallRow = { step: 'invoke.x', to: A, value: '0', data: '0x' };
	if (logs) c.logs = logs;
	return c;
}

const key = (address: viem.Address, topic0: viem.Hex | null) => ({ address, topic0 });
const batch = (logs: viem.Log[], calls: SafeCallRow[]) =>
	sliceBatchLogs(logs, { safe: SAFE, safeTxHash: HASH, calls });
const operation = (
	logs: viem.Log[],
	calls: SafeCallRow[],
	sentTo: viem.Address | null = TIMELOCK,
) => sliceOperationLogs(logs, { timelock: TIMELOCK, id: ID, calls, sentTo });

describe('import-safe slice', () => {
	it('the Safe event topics are the selectors of the Safe 1.4.1 ABI', () => {
		const abi = SafeL2Artifact.abi as viem.Abi;
		const selectorOf = (name: string) =>
			viem.toEventSelector(abi.find((x) => x.type === 'event' && x.name === name) as viem.AbiEvent);
		expect(SAFE_OWN_EVENTS).toEqual([
			selectorOf('ExecutionSuccess'),
			selectorOf('ExecutionFailure'),
			selectorOf('SafeMultiSigTransaction'),
		]);
	});

	it('a batch receipt is cut by the log sequences of its calls', () => {
		const receipt = [log(A, [T]), log(B, [T]), log(A, [T]), log(SAFE, [SUCCESS])];
		const res = batch(receipt, [call([key(A, T), key(B, T)]), call([key(A, T)])]);
		expect(res).toEqual({ ok: true, slices: [[receipt[0], receipt[1]], [receipt[2]]] });
	});

	it("the executing Safe's own events are dropped, the same event of another address is kept", () => {
		const nested = log(NESTED, [SUCCESS]);
		const receipt = [log(SAFE, [MULTISIG]), log(A, [T]), nested, log(SAFE, [SUCCESS])];
		const res = batch(receipt, [call([key(A, T), key(NESTED, SUCCESS)])]);
		expect(res).toEqual({ ok: true, slices: [[receipt[1], nested]] });
	});

	it('another log of the executing Safe is kept', () => {
		const own = log(SAFE, [T]);
		const res = batch([own, log(SAFE, [FAILURE])], [call([key(SAFE, T)])]);
		expect(res).toEqual({ ok: true, slices: [[own]] });
	});

	it('an anonymous log matches topic0 null in its place', () => {
		const anon = log(A, []);
		const res = batch([anon, log(A, [T])], [call([key(A, null), key(A, T)])]);
		expect(res).toEqual({ ok: true, slices: [[anon, expect.anything()]] });
		expect(batch([log(A, [T])], [call([key(A, null)])]).ok).toBe(false);
	});

	it('addresses compare without case', () => {
		const l = log(A, [T]);
		const res = batch([l], [call([key(A.toLowerCase() as viem.Address, T)])]);
		expect(res).toEqual({ ok: true, slices: [[l]] });
	});

	it('a call without logs is cut empty', () => {
		const l = log(A, [T]);
		const res = batch([l], [call([]), call([key(A, T)])]);
		expect(res).toEqual({ ok: true, slices: [[], [l]] });
	});

	it('a receipt that differs from the plan is a mismatch', () => {
		const detail = `logs of batch ${HASH} differ from the plan: the chain state diverged from the fork`;
		// other topic0, an extra log, a missing log
		expect(batch([log(A, [U])], [call([key(A, T)])])).toEqual({ ok: false, detail });
		expect(batch([log(A, [T]), log(A, [T])], [call([key(A, T)])])).toEqual({ ok: false, detail });
		expect(batch([log(A, [T])], [call([key(A, T), key(A, T)])])).toEqual({ ok: false, detail });
		expect(batch([log(B, [T])], [call([key(A, T)])])).toEqual({ ok: false, detail });
	});

	it('a call without logs in plan.json is a mismatch naming the call', () => {
		expect(batch([log(A, [T])], [call([key(A, T)]), call()])).toEqual({
			ok: false,
			detail: `plan.json has no logs for call 1 of batch ${HASH}: it was written by a cannon without import-safe; run cannon plan again`,
		});
	});

	it('an operation receipt is cut at its CallExecuted logs', () => {
		const l0 = log(A, [T]);
		const l2a = log(B, [T]);
		const l2b = log(A, [U]);
		const receipt = [l0, executed(0), executed(1), l2a, l2b, executed(2)];
		const res = operation(receipt, [call([key(A, T)]), call([]), call()]);
		expect(res).toEqual({ ok: true, slices: [[l0], [], [l2a, l2b]] });
	});

	it('a CallExecuted of another id or another timelock is not a boundary', () => {
		const otherId = executed(0, OTHER_ID);
		const otherTimelock = executed(0, ID, A);
		const receipt = [otherId, otherTimelock, executed(0)];
		const res = operation(receipt, [call([key(TIMELOCK, CALL_EXECUTED), key(A, CALL_EXECUTED)])]);
		expect(res).toEqual({ ok: true, slices: [[otherId, otherTimelock]] });
	});

	it('fewer CallExecuted than calls is a mismatch', () => {
		expect(operation([executed(0)], [call(), call()])).toEqual({
			ok: false,
			detail: `logs of operation ${ID} hold 1 CallExecuted of the timelock for 2 calls`,
		});
	});

	it('indices out of order are a mismatch', () => {
		expect(operation([executed(1), executed(0)], [call(), call()])).toEqual({
			ok: false,
			detail: `logs of operation ${ID} hold CallExecuted out of order: position 0 has index 1`,
		});
	});

	it('an operation slice that differs from the logs of its call is a mismatch', () => {
		const res = operation([log(A, [U]), executed(0)], [call([key(A, T)])]);
		expect(res).toEqual({
			ok: false,
			detail: `logs of operation ${ID} differ from the plan at call 0: the chain state diverged from the fork`,
		});
	});

	it("an operation executed through a Safe drops that Safe's own events before call 0", () => {
		const l = log(A, [T]);
		const receipt = [log(SAFE, [MULTISIG]), l, executed(0), log(SAFE, [SUCCESS])];
		const res = operation(receipt, [call([key(A, T)])], SAFE);
		expect(res).toEqual({ ok: true, slices: [[l]] });
		// without sentTo the Safe's events stay in the slice
		expect(operation(receipt, [call([key(A, T)])], null).ok).toBe(false);
	});
});
