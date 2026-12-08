import { batchesOf } from './safe/batch';
import { bigintReplacer } from './value';
import type {
	SafeBatchStage,
	SafeCallRow,
	SafeReport,
	SignatureRow,
	SignerStage,
	TimelockStage,
} from './safe/types';
import { PendingChange, PlanReport, StepResult } from './types';

const MAX_CELL = 200;

export function buildReport(a: {
	pkg: string;
	chainId: number;
	block: bigint;
	steps: StepResult[];
	pending: PendingChange[];
	safe?: SafeReport;
	transportFailures?: number;
	generatedAt?: Date;
	mode?: PlanReport['mode'];
}): PlanReport {
	const counts: Record<string, number> = {};
	for (const s of a.steps) {
		const key = `${s.kind}:${s.status}`;
		counts[key] = (counts[key] ?? 0) + 1;
	}
	for (const p of a.pending) {
		const key = `pending:${p.change}`;
		counts[key] = (counts[key] ?? 0) + 1;
	}
	if (a.safe) {
		const batches = batchesOf(a.safe);
		const tally: [string, number][] = [
			['safe:batch', batches.length],
			['safe:timelock', a.safe.stages.filter((x) => x.kind === 'timelock').length],
			['safe:error', a.safe.errors.length],
			[
				'safe:refused-signature',
				batches.reduce((n, b) => n + b.signatures.filter((x) => !x.accepted).length, 0),
			],
			['safe:unknown-signature', a.safe.unknownSignatures.length],
		];
		for (const [key, n] of tally) if (n > 0) counts[key] = n;
	}
	if (a.transportFailures) counts['rpc:transport-error'] = a.transportFailures;
	const summary: Record<string, number> = {};
	for (const key of Object.keys(counts).sort()) summary[key] = counts[key];

	return {
		version: 1,
		package: a.pkg,
		chainId: a.chainId,
		block: a.block.toString(),
		mode: a.mode ?? 'record',
		generatedAt: (a.generatedAt ?? new Date()).toISOString(),
		summary,
		steps: a.steps,
		pending: a.pending,
		...(a.safe ? { safe: a.safe } : {}),
	};
}

export function toJson(report: PlanReport): string {
	return JSON.stringify(report, bigintReplacer, 2) + '\n';
}

/** One table cell: truncated first, then escaped so that a value can never break the table. */
function cell(text: string | undefined): string {
	if (!text) return '';
	// the cut never splits a surrogate pair: a lone half would print as U+FFFD
	const clipped =
		text.length > MAX_CELL
			? text.slice(0, MAX_CELL - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
			: text;
	return clipped.replace(/\|/g, '\\|').replace(/\r?\n|\r/g, ' ');
}

function json(value: unknown): string | undefined {
	return JSON.stringify(value, bigintReplacer);
}

const ROW_HEADER = ['package', 'step', 'target', 'call', 'getter', 'expected', 'actual', 'detail'];

function row(s: StepResult): string {
	const target = s.target ? `${s.target.name} (${s.target.address})` : undefined;
	const call = s.call ? `${s.call.func}(${s.call.args.map((x) => json(x)).join(', ')})` : undefined;
	const detail = [
		s.orphan
			? `effect: ${s.orphan.effect}, ${s.orphan.conflicting ? 'conflicting' : 'not conflicting'}`
			: '',
		s.explainedBy ? `explained by ${s.explainedBy}` : '',
		s.detail ?? '',
	]
		.filter((p) => p !== '')
		.join('; ');
	const cells = [
		s.pkg,
		s.step,
		target,
		call,
		s.check?.getter ?? s.slot?.getter,
		json(s.check?.expected),
		json(s.check?.actual),
		detail,
	];
	return `| ${cells.map(cell).join(' | ')} |`;
}

function table(header: string[], rows: string[]): string[] {
	return [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows];
}

function section(title: string, steps: StepResult[]): string[] {
	if (steps.length === 0) return [];
	return [`## ${title}`, '', ...table(ROW_HEADER, steps.map(row)), ''];
}

function callCell(c: SafeCallRow): string {
	if (!c.func) return c.data;
	return `${c.func}(${(c.args ?? []).map((x) => json(x)).join(', ')})`;
}

function callsTable(calls: SafeCallRow[]): string[] {
	return table(
		['step', 'target', 'call', 'value'],
		calls.map(
			(c) =>
				`| ${[
					c.step,
					c.to === null ? '(creation)' : c.contract ? `${c.contract} (${c.to})` : c.to,
					callCell(c),
					c.value,
				]
					.map(cell)
					.join(' | ')} |`,
		),
	);
}

function signaturesTable(rows: SignatureRow[], withHash: boolean): string[] {
	const header = [
		...(withHash ? ['safeTxHash'] : []),
		'signer',
		'kind',
		'owner',
		'accepted',
		'error',
	];
	return table(
		header,
		rows.map((r) => {
			const cells = [
				...(withHash ? [r.safeTxHash] : []),
				r.signer ?? '',
				r.kind,
				r.owner ? 'yes' : 'no',
				r.accepted ? 'yes' : 'no',
				r.error ?? '',
			];
			return `| ${cells.map(cell).join(' | ')} |`;
		}),
	);
}

function batchLines(heading: string, b: SafeBatchStage): string[] {
	const lines = [
		heading,
		'',
		...callsTable(b.calls),
		'',
		`- domain hash: ${b.domainHash}`,
		`- message hash: ${b.messageHash}`,
		`- safeTxHash: ${b.safeTxHash}`,
		'',
		'Propose it to the Safe (the RPC URL is yours to fill in):',
		'',
		'```',
		b.propose,
		'```',
		'',
		'A transaction already proposed can be checked with `cast safe simulate` before it is signed.',
		'',
	];
	if (b.signatures.length > 0) lines.push(...signaturesTable(b.signatures, false), '');
	if (b.approvedOnChain.length > 0)
		lines.push(`Approved on chain: ${b.approvedOnChain.join(', ')}`, '');
	lines.push(`Signatures: ${b.confirmations} of ${b.threshold}`, '');
	return lines;
}

function signerLines(n: number, s: SignerStage): string[] {
	return [
		`### Stage ${n}: transactions of ${s.signer} (not a Safe)`,
		'',
		...callsTable(s.calls),
		'',
	];
}

/** The operation of a timelock: its calls and facts, then the batch that schedules it and the one that executes it. */
function timelockLines(n: number, t: TimelockStage, pkg: string): string[] {
	const lines = [
		`### Stage ${n}: operation of timelock ${t.timelock}`,
		'',
		...callsTable(t.calls),
		'',
		`- minDelay: ${t.minDelay} s`,
		`- id: ${t.id}`,
		`- salt: ${t.salt}`,
		`- predecessor: ${t.predecessor}`,
		`- state at the checked block: ${t.state}`,
	];
	if (t.readyAt !== null) {
		lines.push(`- ready at: ${t.readyAt} (${new Date(Number(t.readyAt) * 1000).toISOString()})`);
	}
	lines.push('');
	if (t.state === 'done') {
		lines.push(
			`Executed on chain: run \`cannon alter ${pkg} import-safe <plan.json of the run that planned it>\` before the next build.`,
			'',
		);
	}
	if (t.schedule) {
		lines.push(
			...batchLines(
				`#### Schedule: batch of Safe ${t.schedule.safe}, nonce ${t.schedule.nonce}`,
				t.schedule,
			),
		);
	}
	if (t.execute?.kind === 'batch') {
		lines.push(
			...batchLines(
				`#### Execute: batch of Safe ${t.execute.safe}, nonce ${t.execute.nonce}`,
				t.execute,
			),
		);
	} else if (t.execute) {
		lines.push(
			'#### Execute',
			'',
			'Anyone can execute it (EXECUTOR_ROLE is open), after the ready time, with signer flags of your own:',
			'',
			'```',
			t.execute.command,
			'```',
			'',
		);
	}
	return lines;
}

function safeLines(safe: SafeReport, pkg: string): string[] {
	const lines = ['## Safe', ''];
	if (safe.partialRecord) {
		lines.push(
			`**The record is partial.** If a batch of these steps has already been executed, run \`cannon alter ${pkg} import-safe <plan.json of that run>\` first: otherwise it executes a second time.`,
			'',
		);
	}
	if (safe.errors.length > 0) {
		lines.push('**The Safe section is incomplete, exit 1:**', '');
		for (const e of safe.errors)
			lines.push(`- ${e.step ? `${e.step}: ` : ''}${e.detail.replace(/\r?\n|\r/g, ' ')}`);
		lines.push('');
	}
	for (const s of safe.safes) {
		lines.push(
			`### Safe ${s.address}`,
			'',
			`- version: ${s.version}`,
			`- threshold: ${s.threshold} of ${s.owners.length} owners`,
			`- owners: ${s.owners.join(', ')}`,
			`- nonce: ${s.nonce}`,
			`- MultiSendCallOnly: ${s.multiSend ?? (s.multiSendUnresolved ? 'not resolved, see the errors above' : 'not needed')}`,
			'',
		);
	}
	safe.stages.forEach((st, i) =>
		lines.push(
			...(st.kind === 'batch'
				? batchLines(`### Stage ${i + 1}: batch of Safe ${st.safe}, nonce ${st.nonce}`, st)
				: st.kind === 'timelock'
					? timelockLines(i + 1, st, pkg)
					: signerLines(i + 1, st)),
		),
	);
	if (safe.unknownSignatures.length > 0) {
		lines.push(
			'### Signatures under hashes no batch has',
			'',
			...signaturesTable(safe.unknownSignatures, true),
			'',
		);
	}
	return lines;
}

export function toMarkdown(report: PlanReport): string {
	const lines: string[] = [
		`# cannon plan — ${report.package}`,
		'',
		`chain id ${report.chainId}, block ${report.block}, generated ${report.generatedAt}`,
		'',
		...(report.mode === 'recordless'
			? [
					`No record: the cannonfile was built on a local fork of block ${report.block}, every check reads block ${report.block}.`,
					'',
				]
			: []),
		'## Summary',
		'',
		...table(
			['kind:status', 'count'],
			Object.entries(report.summary).map(([k, n]) => `| ${cell(k)} | ${n} |`),
		),
		'',
	];
	const transport = report.summary['rpc:transport-error'];
	if (transport) {
		lines.push(
			`**${transport} read(s) failed on the RPC transport after retries: the report is incomplete, exit 1.**`,
			'',
		);
	}

	lines.push(
		...section(
			'Drift',
			report.steps.filter((s) => s.status === 'drift'),
		),
	);
	// Array.prototype.sort is stable: conflicting orphans first, input order inside each group.
	const orphans = report.steps
		.filter((s) => s.status === 'orphan')
		.sort(
			(x, y) => Number(y.orphan?.conflicting === true) - Number(x.orphan?.conflicting === true),
		);
	lines.push(...section('Orphans', orphans));

	if (report.pending.length > 0) {
		lines.push(
			'## Will change',
			'',
			...table(
				['step', 'change'],
				report.pending.map((p) => `| ${cell(p.step)} | ${p.change} |`),
			),
			'',
			'Contract sources are not compiled: a changed contract source is not shown here.',
		);
		if (report.pending.some((p) => p.change === 'removed')) {
			lines.push('', 'Removing a step from the cannonfile does not undo its effect on chain.');
		}
		if (report.pending.some((p) => p.change === 'not-executed')) {
			lines.push(
				'',
				"A not-executed step is in the record's definition, but the record has no state for it: the build that wrote the record skipped it (a partial build), and the next build runs it.",
			);
		}
		lines.push('');
	}

	if (report.safe) lines.push(...safeLines(report.safe, report.package));

	lines.push(
		...section(
			'Unresolved',
			report.steps.filter((s) => s.status === 'unresolved'),
		),
	);
	lines.push(
		...section(
			'Not checked',
			report.steps.filter(
				(s) => s.status === 'unchecked' || s.status === 'skipped' || s.status === 'error',
			),
		),
	);

	return lines.join('\n').replace(/\n+$/, '') + '\n';
}
