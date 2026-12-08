import {
	batch,
	HASH,
	OP_ID,
	OP_SALT,
	OTHER_HASH,
	SAFE,
	safeReport,
	TIMELOCK,
	timelockStage,
} from './__fixtures__/safe-report';
import { buildReport, toJson, toMarkdown } from './report';
import type { SafeReport } from './safe/types';

const PKG = 'demo:1.0.0';

function md(safe: SafeReport): string {
	return toMarkdown(
		buildReport({
			pkg: PKG,
			chainId: 31337,
			block: 123n,
			steps: [],
			pending: [],
			safe,
			generatedAt: new Date('2026-01-02T03:04:05.000Z'),
		}),
	);
}

const ZERO32 = `0x${'00'.repeat(32)}`;

describe('timelock stage in plan.md', () => {
	it('an unscheduled operation shows its calls, id, salt, state, ready time, the schedule batch and the execute batch', () => {
		const text = md(safeReport({ stages: [timelockStage()] }));
		const order = [
			`### Stage 1: operation of timelock ${TIMELOCK}`,
			'| invoke.setValue |',
			'- minDelay: 3600 s',
			`- id: ${OP_ID}`,
			`- salt: ${OP_SALT}`,
			`- predecessor: ${ZERO32}`,
			'- state at the checked block: unscheduled',
			'- ready at: 1003600 (1970-01-12T14:46:40.000Z)',
			`#### Schedule: batch of Safe ${SAFE}, nonce 7`,
			'cast safe propose',
			`#### Execute: batch of Safe ${SAFE}, nonce 8`,
		];
		let at = -1;
		for (const needle of order) {
			const next = text.indexOf(needle, at + 1);
			expect(`${needle} @${next}`).not.toBe(`${needle} @-1`);
			expect(next).toBeGreaterThan(at);
			at = next;
		}
		expect(text).toContain(`- safeTxHash: ${HASH}`);
		expect(text).toContain(`- safeTxHash: ${OTHER_HASH}`);
	});

	it('a pending operation shows only the execute batch and its ready time', () => {
		const text = md(
			safeReport({
				stages: [timelockStage({ state: 'pending', readyAt: '1003600', schedule: null })],
			}),
		);
		expect(text).not.toContain('#### Schedule');
		expect(text).toContain('- state at the checked block: pending');
		expect(text).toContain('- ready at: 1003600 (1970-01-12T14:46:40.000Z)');
		expect(text).toContain(`#### Execute: batch of Safe ${SAFE}, nonce 8`);
	});

	it('an open executor shows the cast send line', () => {
		const command = `cast send ${TIMELOCK} "executeBatch(address[],uint256[],bytes[],bytes32,bytes32)" "[]" "[]" "[]" ${ZERO32} ${OP_SALT}`;
		const text = md(
			safeReport({
				stages: [
					timelockStage({ state: 'ready', schedule: null, execute: { kind: 'send', command } }),
				],
			}),
		);
		expect(text).not.toContain('#### Execute: batch');
		expect(text).toContain(
			[
				'#### Execute',
				'',
				'Anyone can execute it (EXECUTOR_ROLE is open), after the ready time, with signer flags of your own:',
				'',
				'```',
				command,
				'```',
			].join('\n'),
		);
	});

	it('a done operation shows the import hint and no batch', () => {
		const text = md(
			safeReport({
				stages: [timelockStage({ state: 'done', readyAt: null, schedule: null, execute: null })],
			}),
		);
		expect(text).toContain(
			`Executed on chain: run \`cannon alter ${PKG} import-safe <plan.json of the run that planned it>\` before the next build.`,
		);
		expect(text).not.toContain('#### Schedule');
		expect(text).not.toContain('#### Execute');
		expect(text).not.toContain('- ready at');
	});

	it('the window warning is printed under the Safe heading only for a partial record', () => {
		const warning = `**The record is partial.** If a batch of these steps has already been executed, run \`cannon alter ${PKG} import-safe <plan.json of that run>\` first: otherwise it executes a second time.`;
		const partial = md(safeReport({ partialRecord: true }));
		expect(partial).toContain(`## Safe\n\n${warning}\n\n`);
		expect(md(safeReport({ partialRecord: false }))).not.toContain('The record is partial');
	});

	it('the warning comes before the errors', () => {
		const text = md(safeReport({ partialRecord: true, errors: [{ detail: 'boom' }] }));
		expect(text.indexOf('The record is partial')).toBeLessThan(text.indexOf('exit 1:'));
	});

	it('a batch of the top level keeps its heading', () => {
		const text = md(safeReport({ stages: [batch()] }));
		expect(text).toContain(`### Stage 1: batch of Safe ${SAFE}, nonce 7\n`);
		expect(text).not.toContain('#### ');
	});

	it('toJson keeps the timelock stage with no bigint', () => {
		const stage = timelockStage();
		const report = buildReport({
			pkg: PKG,
			chainId: 31337,
			block: 123n,
			steps: [],
			pending: [],
			safe: safeReport({ stages: [stage] }),
		});
		const parsed = JSON.parse(toJson(report));
		expect(parsed.safe.stages[0]).toEqual(stage);
		expect(parsed.safe.partialRecord).toBe(false);
	});
});
