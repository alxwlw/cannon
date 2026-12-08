import { buildReport } from './report';
import { exitCodeOf } from './rows';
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
