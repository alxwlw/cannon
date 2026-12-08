import { buildReport } from './report';
import { exitCodeOf } from './rows';
import type { SafeBatchStage, SafeReport, TimelockStage } from './safe/types';
import { PendingChange, PlanReport, StepResult } from './types';

describe('exitCodeOf and the summary for not-executed steps', () => {
	const step = (over: Partial<StepResult> = {}): StepResult => ({
		pkg: 'demo:1.0.0',
		step: 'invoke.setup',
		kind: 'invoke',
		status: 'in-sync',
		order: 0,
		...over,
	});
	const report = (steps: StepResult[] = [], pending: PendingChange[] = []): PlanReport =>
		buildReport({ pkg: 'demo:1.0.0', chainId: 31337, block: 123n, steps, pending });

	it('a not-executed step alone exits 2', () => {
		expect(exitCodeOf(report([step()], [{ step: 'invoke.x', change: 'not-executed' }]))).toBe(2);
	});

	it('the summary counts pending:not-executed', () => {
		const r = report(
			[],
			[
				{ step: 'invoke.x', change: 'not-executed' },
				{ step: 'invoke.y', change: 'not-executed' },
				{ step: 'invoke.z', change: 'added' },
			],
		);
		expect(r.summary).toEqual({ 'pending:added': 1, 'pending:not-executed': 2 });
	});
});

describe('the summary and exitCodeOf over timelock stages', () => {
	const sig = (accepted: boolean) =>
		({ safeTxHash: '0x1', signer: null, kind: 'approved', owner: true, accepted }) as const;
	const nested = (accepted: boolean) =>
		({ kind: 'batch', signatures: [sig(accepted)] }) as unknown as SafeBatchStage;
	const safe = (stages: SafeReport['stages']): SafeReport => ({
		safes: [],
		stages,
		unknownSignatures: [],
		errors: [],
		partialRecord: false,
	});
	const timelock = (schedule: SafeBatchStage | null, execute: SafeBatchStage | null) =>
		({ kind: 'timelock', schedule, execute }) as unknown as TimelockStage;
	const report = (stages: SafeReport['stages']) =>
		buildReport({
			pkg: 'demo:1.0.0',
			chainId: 31337,
			block: 123n,
			steps: [],
			pending: [],
			safe: safe(stages),
		});

	it('the summary counts safe:timelock and the nested batches under safe:batch', () => {
		const r = report([
			nested(true),
			timelock(nested(true), nested(false)),
			timelock(null, nested(true)),
			timelock(null, null),
		]);
		expect(r.summary).toEqual({
			'safe:batch': 4,
			'safe:timelock': 3,
			'safe:refused-signature': 1,
		});
	});

	it('a refused signature under a nested batch exits 2, an accepted one exits 0', () => {
		expect(exitCodeOf(report([timelock(null, nested(false))]))).toBe(2);
		expect(exitCodeOf(report([timelock(nested(false), null)]))).toBe(2);
		expect(exitCodeOf(report([timelock(nested(true), nested(true))]))).toBe(0);
	});
});
