import * as viem from 'viem';
import {
	CHAIN_ID,
	PKG,
	SAFE_A,
	SAFE_B,
	TARGET,
	TIMELOCK,
	batchStage,
	planFile,
	row,
	timelockStage,
} from './__fixtures__/plan';
import { checkPlanFile } from './file';
import type { BatchUnit, ImportUnit } from './file';
import type { Finder } from './search';
import { walkExecutions } from './walk';

const SALT = `0x${'11'.repeat(32)}` as viem.Hex;
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as viem.Hex;
const calls = (n: number) => [row(`invoke.S${n}`, TARGET, `0xaa0${n}`)];

const unitsOf = (stages: Parameters<typeof planFile>[0]) =>
	checkPlanFile(planFile(stages), { chainId: CHAIN_ID, packageRef: PKG });

const op = (extra: Partial<Parameters<typeof timelockStage>[0]> = {}) =>
	timelockStage({
		timelock: TIMELOCK,
		calls: [row('invoke.C', TARGET, '0xcc03')],
		salt: SALT,
		state: 'unscheduled',
		minDelay: '3600',
		safe: SAFE_A,
		scheduleNonce: 7n,
		executeNonce: 8n,
		...extra,
	});

/** answers from a table keyed by `safeTxHash` / operation id, and records every question */
function finder(
	safes: Record<string, { txHash: viem.Hex; success: boolean }>,
	ops: Record<string, viem.Hex> = {},
) {
	const asked: string[] = [];
	const find: Finder = {
		safeExecution: async (_safe, h) => {
			asked.push(h);
			return safes[h] ?? null;
		},
		operationExecution: async (_t, id) => {
			asked.push(id);
			return ops[id] ?? null;
		},
	};
	return { find, asked };
}

const batches = (units: ImportUnit[]) => units.filter((u): u is BatchUnit => u.kind === 'batch');
const ok = (n: number) => ({ txHash: tx(n), success: true });

describe('walkExecutions', () => {
	it('batches of one Safe are walked by nonce, whatever their stage order', async () => {
		const plan = unitsOf([
			batchStage(SAFE_A, 9n, calls(9)),
			batchStage(SAFE_A, 7n, calls(7)),
			batchStage(SAFE_A, 8n, calls(8)),
		]);
		const [b9, b7, b8] = batches(plan.units);
		const { find } = finder({
			[b7.safeTxHash]: ok(7),
			[b8.safeTxHash]: ok(8),
			[b9.safeTxHash]: ok(9),
		});
		const w = await walkExecutions(plan, find);
		expect(w.executed.map((e) => [(e.unit as BatchUnit).nonce, e.txHash])).toEqual([
			[7n, tx(7)],
			[8n, tx(8)],
			[9n, tx(9)],
		]);
		expect(w.lines).toEqual([]);
		expect(w.errors).toEqual([]);
	});

	it('a batch after an unexecuted nonce is not imported even when its hash is on chain', async () => {
		const plan = unitsOf([batchStage(SAFE_A, 7n, calls(7)), batchStage(SAFE_A, 8n, calls(8))]);
		const [b7, b8] = batches(plan.units);
		const { find, asked } = finder({ [b8.safeTxHash]: ok(8) });
		const w = await walkExecutions(plan, find);
		expect(w.executed).toEqual([]);
		expect(w.lines).toEqual([
			`not executed: batch ${b7.safeTxHash} (Safe ${SAFE_A}, nonce 7)`,
			`skipped: batch ${b8.safeTxHash} (Safe ${SAFE_A}, nonce 8) follows batch ${b7.safeTxHash} that was not imported`,
		]);
		expect(asked).toEqual([b7.safeTxHash]);
	});

	it('a failed execution is an error and stops the Safe', async () => {
		const plan = unitsOf([
			batchStage(SAFE_A, 7n, calls(7)),
			batchStage(SAFE_A, 8n, calls(8)),
			batchStage(SAFE_A, 9n, calls(9)),
		]);
		const [b7, b8, b9] = batches(plan.units);
		const { find, asked } = finder({
			[b7.safeTxHash]: { txHash: tx(7), success: false },
			[b8.safeTxHash]: ok(8),
		});
		const w = await walkExecutions(plan, find);
		expect(w.executed).toEqual([]);
		expect(w.errors).toEqual([
			`batch ${b7.safeTxHash} (Safe ${SAFE_A}, nonce 7) failed on chain in transaction ${tx(7)}: its calls reverted, nothing to import`,
		]);
		expect(w.lines).toEqual([
			`skipped: batch ${b8.safeTxHash} (Safe ${SAFE_A}, nonce 8) follows batch ${b7.safeTxHash} that was not imported`,
			`skipped: batch ${b9.safeTxHash} (Safe ${SAFE_A}, nonce 9) follows batch ${b7.safeTxHash} that was not imported`,
		]);
		expect(asked).toEqual([b7.safeTxHash]);
	});

	it('two Safes are walked independently', async () => {
		const plan = unitsOf([batchStage(SAFE_A, 7n, calls(1)), batchStage(SAFE_B, 3n, calls(2))]);
		const [a7, b3] = batches(plan.units);
		const { find } = finder({ [b3.safeTxHash]: ok(3) });
		const w = await walkExecutions(plan, find);
		expect(w.executed.map((e) => [(e.unit as BatchUnit).safe, e.txHash])).toEqual([
			[SAFE_B, tx(3)],
		]);
		expect(w.lines).toEqual([`not executed: batch ${a7.safeTxHash} (Safe ${SAFE_A}, nonce 7)`]);
	});

	it('the Safes are walked in order of their first appearance in the plan', async () => {
		const plan = unitsOf([
			batchStage(SAFE_B, 5n, calls(1)),
			batchStage(SAFE_A, 7n, calls(2)),
			batchStage(SAFE_B, 4n, calls(3)),
		]);
		const [b5, a7, b4] = batches(plan.units);
		const { find } = finder({
			[b5.safeTxHash]: ok(5),
			[a7.safeTxHash]: ok(7),
			[b4.safeTxHash]: ok(4),
		});
		const w = await walkExecutions(plan, find);
		expect(w.executed.map((e) => e.txHash)).toEqual([tx(4), tx(5), tx(7)]);
	});

	it('schedule and execute batches hold their place in the nonce sequence but close nothing', async () => {
		const stage = op();
		const plan = unitsOf([stage, batchStage(SAFE_A, 9n, calls(9))]);
		const [sched, exec, calls9] = batches(plan.units);
		const { find } = finder(
			{
				[sched.safeTxHash]: ok(7),
				[exec.safeTxHash]: ok(8),
				[calls9.safeTxHash]: ok(9),
			},
			{ [stage.id]: tx(8) },
		);
		const w = await walkExecutions(plan, find);
		expect(w.executed.map((e) => [e.unit.kind, e.txHash])).toEqual([
			['batch', tx(9)],
			['timelock', tx(8)],
		]);
		expect(w.lines).toEqual([
			`executed: the schedule batch ${sched.safeTxHash} of timelock operation ${stage.id}, nothing to import`,
			`executed: the execute batch ${exec.safeTxHash} of timelock operation ${stage.id}, nothing to import`,
		]);
	});

	it('an unexecuted schedule batch stops the batches after it', async () => {
		const stage = op();
		const plan = unitsOf([stage, batchStage(SAFE_A, 9n, calls(9))]);
		const [sched, exec, calls9] = batches(plan.units);
		const { find, asked } = finder({ [calls9.safeTxHash]: ok(9) });
		const w = await walkExecutions(plan, find);
		expect(w.executed).toEqual([]);
		expect(w.lines.slice(0, 3)).toEqual([
			`not executed: batch ${sched.safeTxHash} (Safe ${SAFE_A}, nonce 7)`,
			`skipped: batch ${exec.safeTxHash} (Safe ${SAFE_A}, nonce 8) follows batch ${sched.safeTxHash} that was not imported`,
			`skipped: batch ${calls9.safeTxHash} (Safe ${SAFE_A}, nonce 9) follows batch ${sched.safeTxHash} that was not imported`,
		]);
		expect(asked).not.toContain(calls9.safeTxHash);
	});

	it('an operation is found by CallExecuted whoever executed it', async () => {
		const stage = op();
		const plan = unitsOf([stage]);
		const [sched, exec] = batches(plan.units);
		const { find } = finder({ [sched.safeTxHash]: ok(7) }, { [stage.id]: tx(42) });
		const w = await walkExecutions(plan, find);
		expect(w.executed).toHaveLength(1);
		expect(w.executed[0].unit.kind).toBe('timelock');
		expect(w.executed[0].txHash).toBe(tx(42));
		expect(w.lines).toContain(`not executed: batch ${exec.safeTxHash} (Safe ${SAFE_A}, nonce 8)`);
	});

	it('an operation done at block B is named as executed before the plan, not searched', async () => {
		const stage = op({ state: 'done' });
		const plan = unitsOf([stage]);
		const { find, asked } = finder({}, { [stage.id]: tx(1) });
		const w = await walkExecutions(plan, find);
		expect(w.executed).toEqual([]);
		expect(w.lines).toEqual([
			`timelock operation ${stage.id} was executed before block ${plan.block} of this plan.json: import it with the plan.json of the run that planned it`,
		]);
		expect(plan.block).toBe(123n);
		expect(asked).toEqual([]);
	});

	it('an unexecuted operation is named', async () => {
		const stage = op({ send: true });
		const plan = unitsOf([stage]);
		const { find } = finder({ [batches(plan.units)[0].safeTxHash]: ok(7) });
		const w = await walkExecutions(plan, find);
		expect(w.executed).toEqual([]);
		expect(w.lines).toContain(
			`not executed: timelock operation ${stage.id} (timelock ${TIMELOCK})`,
		);
	});
});
