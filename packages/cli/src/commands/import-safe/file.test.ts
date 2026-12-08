import _ from 'lodash';
import * as viem from 'viem';
import { executeCallData, operationId, operationOf, scheduleCallData } from '../plan/safe/timelock';
import type { PlanReport } from '../plan/types';
import {
	CHAIN_ID,
	MULTISEND_141,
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
import { ImportSafeError, checkPlanFile, readPlanFile } from './file';

const ARGS = { chainId: CHAIN_ID, packageRef: PKG };
const SALT = `0x${'11'.repeat(32)}` as viem.Hex;
const rows = () => [row('deploy.A', TARGET, '0xaa01'), row('invoke.B', TARGET, '0xbb02')];

const operationStage = (extra: Partial<Parameters<typeof timelockStage>[0]> = {}) =>
	timelockStage({
		timelock: TIMELOCK,
		calls: [row('invoke.C', TARGET, '0xcc03')],
		salt: SALT,
		state: 'unscheduled',
		minDelay: '3600',
		safe: SAFE_B,
		scheduleNonce: 8n,
		executeNonce: 9n,
		...extra,
	});

const full = () =>
	planFile([
		batchStage(SAFE_A, 7n, rows()),
		operationStage(),
		{ kind: 'signer', signer: TARGET, calls: [row('invoke.D', TARGET, '0xdd04')] },
	]);

const refused = (plan: PlanReport, text: RegExp | string) => {
	expect(() => checkPlanFile(plan, ARGS)).toThrow(ImportSafeError);
	expect(() => checkPlanFile(plan, ARGS)).toThrow(text);
};

describe('checkPlanFile', () => {
	it('a consistent plan.json gives its units in stage order', () => {
		const plan = full();
		const { block, units } = checkPlanFile(plan, ARGS);
		expect(block).toBe(123n);
		const stage = plan.safe!.stages[1] as ReturnType<typeof timelockStage>;
		expect(units.map((u) => (u.kind === 'batch' ? u.role : u.kind))).toEqual([
			'calls',
			'schedule',
			'execute',
			'timelock',
		]);
		expect(units[0]).toMatchObject({ safe: SAFE_A, nonce: 7n, calls: rows() });
		expect(units[1]).toMatchObject({ safe: SAFE_B, nonce: 8n, operation: stage.id });
		expect(units[2]).toMatchObject({ safe: SAFE_B, nonce: 9n, operation: stage.id });
		expect(units[0]).not.toHaveProperty('operation');
		expect(units[3]).toEqual({
			kind: 'timelock',
			timelock: TIMELOCK,
			id: stage.id,
			state: 'unscheduled',
			calls: stage.calls,
		});
	});

	it('a plan.json of another chain is refused', () => {
		const plan = full();
		plan.chainId = 1;
		refused(plan, /plan.json is for chain 1, the command runs on chain 31337/);
	});

	it('a plan.json of another package is refused', () => {
		const plan = full();
		plan.package = 'other:1.0.0@main';
		refused(plan, /plan.json is for package other:1.0.0@main, the command alters flow:1.0.0@main/);
	});

	it('a batch whose safeTxHash does not match its fields is refused', () => {
		const plan = full();
		(plan.safe!.stages[0] as any).safeTxHash = `0x${'22'.repeat(32)}`;
		refused(
			plan,
			/safeTxHash 0x[0-9a-f]+ of batch \(Safe 0x[0-9a-fA-F]+, nonce 7\) does not match its fields/,
		);
	});

	it('a batch whose nonce differs from its transaction is refused', () => {
		const plan = full();
		(plan.safe!.stages[0] as any).tx.nonce = '6';
		refused(plan, /the nonce of the transaction of batch \(Safe 0x[0-9a-fA-F]+, nonce 7\) is 6/);
	});

	it.each(['gasToken', 'refundReceiver', 'to'] as const)(
		'a batch whose %s differs is refused',
		(f) => {
			const plan = full();
			(plan.safe!.stages[0] as any).tx[f] = SAFE_B;
			refused(plan, /does not match its calls/);
		},
	);

	it('a batch whose data does not match its calls is refused', () => {
		const plan = full();
		(plan.safe!.stages[0] as any).calls[1].data = '0xbb03';
		refused(plan, /the transaction of batch 0x[0-9a-f]+ does not match its calls/);
	});

	it('a multi-call batch whose to is not the MultiSendCallOnly of its Safe is refused', () => {
		const plan = full();
		(plan.safe!.stages[0] as any).tx.to = TARGET;
		refused(plan, /the transaction of batch 0x[0-9a-f]+ does not match its calls/);
		const other = full();
		other.safe!.safes[0].multiSend = TARGET;
		refused(other, /the transaction of batch 0x[0-9a-f]+ does not match its calls/);
		expect(MULTISEND_141).not.toBe(TARGET);
	});

	it('a single-call batch is the call itself, operation 0', () => {
		const one = () => planFile([batchStage(SAFE_A, 3n, [row('invoke.A', TARGET, '0xaa01')])]);
		const { units } = checkPlanFile(one(), ARGS);
		expect(units).toHaveLength(1);
		const bad = one();
		(bad.safe!.stages[0] as any).tx.operation = 1;
		refused(bad, /does not match its calls/);
	});

	it('a timelock operation whose id does not match its calls, salt and predecessor is refused', () => {
		const plan = full();
		(plan.safe!.stages[1] as any).salt = `0x${'33'.repeat(32)}`;
		refused(
			plan,
			/id 0x[0-9a-f]+ of the timelock operation does not match its calls, salt and predecessor/,
		);
		const pre = full();
		(pre.safe!.stages[1] as any).predecessor = `0x${'44'.repeat(32)}`;
		refused(pre, /does not match its calls, salt and predecessor/);
	});

	const op = () =>
		operationOf(
			[{ step: 'invoke.C', from: viem.zeroAddress, to: TARGET, value: 0n, data: '0xcc03' }],
			SALT,
		);

	it('a schedule batch that schedules something else is refused', () => {
		const plan = full();
		const stage = plan.safe!.stages[1] as any;
		stage.schedule = batchStage(SAFE_B, 8n, [
			row('invoke.C', TIMELOCK, scheduleCallData(op(), 60n)),
		]);
		refused(
			plan,
			/the schedule batch 0x[0-9a-f]+ of timelock operation 0x[0-9a-f]+ does not schedule it/,
		);
	});

	it('a schedule batch that calls another address than the timelock is refused', () => {
		const plan = full();
		const stage = plan.safe!.stages[1] as any;
		stage.schedule = batchStage(SAFE_B, 8n, [
			row('invoke.C', TARGET, scheduleCallData(op(), 3600n)),
		]);
		refused(plan, /does not schedule it/);
	});

	it('an execute batch that executes something else is refused', () => {
		const plan = full();
		const stage = plan.safe!.stages[1] as any;
		const other = operationOf(
			[{ step: 'invoke.C', from: viem.zeroAddress, to: TARGET, value: 0n, data: '0xcc04' }],
			SALT,
		);
		expect(operationId(other)).not.toBe(stage.id);
		stage.execute = batchStage(SAFE_B, 9n, [row('invoke.C', TIMELOCK, executeCallData(other))]);
		refused(
			plan,
			/the execute batch 0x[0-9a-f]+ of timelock operation 0x[0-9a-f]+ does not execute it/,
		);
	});

	it('a cast send execute gives the operation and no execute batch', () => {
		const sent = planFile([operationStage({ send: true })]);
		expect(
			checkPlanFile(sent, ARGS).units.map((u) => (u.kind === 'batch' ? u.role : u.kind)),
		).toEqual(['schedule', 'timelock']);
		const ready = planFile([operationStage({ state: 'ready', send: true })]);
		expect(checkPlanFile(ready, ARGS).units.map((u) => u.kind)).toEqual(['timelock']);
	});

	it('a call with a null to is refused', () => {
		const plan = full();
		(plan.safe!.stages[0] as any).calls[0].to = null;
		refused(plan, /call 0 of batch \(Safe 0x[0-9a-fA-F]+, nonce 7\).* has a null to/);
		const tl = full();
		(tl.safe!.stages[1] as any).calls[0].to = null;
		refused(tl, /has a null to/);
	});

	it('the first error wins, in stage order', () => {
		const plan = full();
		(plan.safe!.stages[0] as any).safeTxHash = `0x${'22'.repeat(32)}`;
		(plan.safe!.stages[1] as any).salt = `0x${'33'.repeat(32)}`;
		refused(plan, /safeTxHash/);
	});
});

describe('readPlanFile', () => {
	it('refuses another version and a plan.json without a safe section', () => {
		const plan = _.cloneDeep(full());
		expect(readPlanFile(JSON.stringify(plan))).toEqual(plan);
		expect(() => readPlanFile(JSON.stringify({ ...plan, version: 2 }))).toThrow(
			'plan.json version 2 is not supported, expected 1',
		);
		expect(() => readPlanFile(JSON.stringify({ ...plan, safe: undefined }))).toThrow(
			'plan.json has no safe section: there is nothing to import',
		);
		expect(() => readPlanFile('{')).toThrow(ImportSafeError);
		expect(() => readPlanFile('null')).toThrow(/version/);
	});
});
