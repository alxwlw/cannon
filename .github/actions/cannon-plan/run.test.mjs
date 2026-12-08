import assert from 'node:assert/strict';
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from './run.mjs';

const MARKER = '<!-- cannon-plan:p:1@main@31337 -->';

const inSyncReport = { version: 1, steps: [{ step: 'deploy.A', status: 'in-sync' }], pending: [] };
const changedReport = {
	version: 1,
	steps: [],
	pending: [{ step: 'invoke.setCount', change: 'changed' }],
};

/** Builds the temp dir, the env and a recording fetch; `files` are written into `plan/`. */
function setup({ files = {}, env = {}, event, responses = [] } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'cannon-plan-run-'));
	const planDir = join(dir, 'plan');
	mkdirSync(planDir);
	for (const [name, content] of Object.entries(files)) writeFileSync(join(planDir, name), content);
	const output = join(dir, 'output');
	const summary = join(dir, 'summary');
	const eventPath = join(dir, 'event.json');
	writeFileSync(output, '');
	writeFileSync(summary, '');
	writeFileSync(
		eventPath,
		JSON.stringify(event ?? { pull_request: { number: 7, head: { repo: { full_name: 'o/r' } } } }),
	);
	const calls = [];
	const queue = [...responses];
	const fetch = async (url, init = {}) => {
		calls.push({ method: init.method ?? 'GET', url, body: init.body });
		const next = queue.shift() ?? { status: 500, json: {} };
		return {
			ok: next.status >= 200 && next.status < 300,
			status: next.status,
			statusText: '',
			json: async () => next.json,
			text: async () => JSON.stringify(next.json),
		};
	};
	const lines = [];
	const fullEnv = {
		PACKAGE_REF: 'p:1@main',
		CHAIN_ID: '31337',
		FAIL_ON: 'drift',
		COMMENT: 'true',
		CLI_VERSION: '1.2.3',
		CLI_COMMAND: '',
		PLAN_EXIT_CODE: '0',
		PLAN_DIR: planDir,
		CANNON_PLAN_TOKEN: 'tok',
		GITHUB_OUTPUT: output,
		GITHUB_STEP_SUMMARY: summary,
		GITHUB_EVENT_PATH: eventPath,
		GITHUB_REPOSITORY: 'o/r',
		GITHUB_API_URL: 'https://api.test',
		GITHUB_SERVER_URL: 'https://gh.test',
		GITHUB_RUN_ID: '99',
		...env,
	};
	const run = (argv) => main({ argv, env: fullEnv, fetch, log: (l) => lines.push(l) });
	const outputs = () =>
		Object.fromEntries(
			readFileSync(output, 'utf8')
				.split('\n')
				.filter(Boolean)
				.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
		);
	return { dir, planDir, run, calls, lines, outputs, summary: () => readFileSync(summary, 'utf8') };
}

const created = { status: 201, json: { id: 1, html_url: 'https://gh.test/c/1' } };

test('main inputs: every input error is an ::error line and the code is 1', async () => {
	const t = setup({
		env: { PACKAGE_REF: '', FAIL_ON: 'x', CLI_VERSION: '1.2.3', CLI_COMMAND: 'c' },
	});
	assert.equal(await t.run(['inputs']), 1);
	const errors = t.lines.filter((l) => l.startsWith('::error title=cannon plan::'));
	assert.equal(errors.length, 3);
	assert.equal(errors.length, t.lines.length);
});

test('main inputs: valid inputs return 0', async () => {
	const t = setup();
	assert.equal(await t.run(['inputs']), 0);
	assert.deepEqual(t.lines, []);
});

test('main report: exit 0 writes the outputs and the summary, and creates the comment', async () => {
	const t = setup({
		files: { 'plan.json': JSON.stringify(inSyncReport), 'plan.md': '# cannon plan — p' },
		responses: [{ status: 200, json: [] }, created],
	});
	assert.equal(await t.run(['report']), 0);
	const out = t.outputs();
	assert.equal(out.outcome, 'in-sync');
	assert.equal(out.fail, 'false');
	assert.equal(out['exit-code'], '0');
	assert.equal(out['plan-json'], `${t.planDir}/plan.json`);
	assert.equal(out['plan-md'], `${t.planDir}/plan.md`);
	assert.equal(out['artifact-name'], 'cannon-plan-p-1-main-31337');
	assert.ok(t.summary().includes('# cannon plan — p'));
	assert.ok(!t.summary().includes(MARKER));
	assert.ok(t.lines.includes('cannon-plan: outcome=in-sync exit=0 drift=0 pending=0 signatures=0'));
	assert.ok(t.lines.includes('cannon-plan: comment created https://gh.test/c/1'));
	const post = t.calls[1];
	assert.equal(post.method, 'POST');
	assert.ok(JSON.parse(post.body).body.startsWith(MARKER));
});

test('main report: exit 1 with plan.md still comments the report under the failure line', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '1' },
		files: { 'plan.json': JSON.stringify(inSyncReport), 'plan.md': '# cannon plan — p' },
		responses: [{ status: 200, json: [] }, created],
	});
	assert.equal(await t.run(['report']), 0);
	const body = JSON.parse(t.calls[1].body).body;
	assert.ok(body.includes('### cannon plan: `error`'));
	assert.ok(body.includes('# cannon plan — p'));
	assert.equal(t.outputs().fail, 'true');
	assert.equal(t.outputs().outcome, 'error');
});

test('main report: a run without plan.json updates the comment with the failure', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '1' },
		responses: [
			{
				status: 200,
				json: [{ id: 3, body: `${MARKER}\n### cannon plan: \`in-sync\`\n\nin sync` }],
			},
			{ status: 200, json: { id: 3, html_url: 'https://gh.test/c/3' } },
		],
	});
	assert.equal(await t.run(['report']), 0);
	const patch = t.calls[1];
	assert.equal(patch.method, 'PATCH');
	assert.equal(patch.url, 'https://api.test/repos/o/r/issues/comments/3');
	assert.ok(JSON.parse(patch.body).body.includes('No report was written'));
	assert.equal(t.outputs()['plan-json'], '');
	assert.equal(t.outputs()['plan-md'], '');
	assert.ok(t.lines.includes('cannon-plan: comment updated https://gh.test/c/3'));
});

test('main report: a plan.json that is not JSON counts as no report, and exit 0 is then an error', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '0', COMMENT: 'false' },
		files: { 'plan.json': '{not json' },
	});
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.outputs()['plan-json'], '');
	assert.equal(t.outputs().outcome, 'error');
	assert.equal(t.outputs().fail, 'true');
});

test('main report: exit 0 without plan.json rewrites an old in-sync comment with the error', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '0' },
		responses: [
			{
				status: 200,
				json: [{ id: 3, body: `${MARKER}\n### cannon plan: \`in-sync\`\n\nin sync` }],
			},
			{ status: 200, json: { id: 3, html_url: 'https://gh.test/c/3' } },
		],
	});
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.outputs().outcome, 'error');
	assert.equal(t.outputs().fail, 'true');
	const body = JSON.parse(t.calls[1].body).body;
	assert.ok(body.includes('### cannon plan: `error`'));
	assert.ok(body.includes('wrote no plan.json'));
});

test('main report: a failed earlier step rewrites an old in-sync comment with an error', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '', PLAN_OUTCOME: 'skipped' },
		responses: [
			{
				status: 200,
				json: [{ id: 3, body: `${MARKER}\n### cannon plan: \`in-sync\`\n\nin sync` }],
			},
			{ status: 200, json: { id: 3, html_url: 'https://gh.test/c/3' } },
		],
	});
	assert.equal(await t.run(['report']), 0);
	const out = t.outputs();
	assert.equal(out.outcome, 'error');
	assert.equal(out.fail, 'true');
	assert.equal(out.message, 'the action failed before cannon plan ran: see the run log');
	const patch = t.calls[1];
	assert.equal(patch.method, 'PATCH');
	const body = JSON.parse(patch.body).body;
	assert.ok(body.includes('### cannon plan: `error`'));
	assert.ok(body.includes('the action failed before cannon plan ran'));
	assert.ok(!body.includes('rpc-url is empty'));
	assert.ok(!body.includes('in sync'));
});

test('main report: a failed plan step with no exit code is the same error', async () => {
	const t = setup({ env: { PLAN_EXIT_CODE: '', PLAN_OUTCOME: 'failure', COMMENT: 'false' } });
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.outputs().message, 'the action failed before cannon plan ran: see the run log');
	assert.equal(t.outputs().fail, 'true');
});

test('main report: a fork pull request with an empty rpc-url stays skipped when the plan step succeeded', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '', PLAN_OUTCOME: 'success' },
		event: { pull_request: { number: 7, head: { repo: { full_name: 'x/r' } } } },
	});
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.outputs().outcome, 'skipped');
	assert.equal(t.outputs().fail, 'false');
	assert.equal(t.calls.length, 0);
});

test('main report: an empty rpc-url elsewhere stays rpc-url is empty when the plan step succeeded', async () => {
	const t = setup({ env: { PLAN_EXIT_CODE: '', PLAN_OUTCOME: 'success', COMMENT: 'false' } });
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.outputs().message, 'rpc-url is empty');
	assert.equal(t.outputs().fail, 'true');
});

test('main report: a failed earlier step in a fork pull request fails with no comment', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '', PLAN_OUTCOME: 'skipped' },
		event: { pull_request: { number: 7, head: { repo: { full_name: 'x/r' } } } },
	});
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.outputs().outcome, 'error');
	assert.equal(t.outputs().fail, 'true');
	assert.equal(t.calls.length, 0);
});

test('main report: no comment outside a pull request', async () => {
	const t = setup({ event: { push: true }, files: { 'plan.json': JSON.stringify(inSyncReport) } });
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.calls.length, 0);
	assert.equal(t.outputs().outcome, 'in-sync');
});

test('main report: comment false writes no comment', async () => {
	const t = setup({
		env: { COMMENT: 'false' },
		files: { 'plan.json': JSON.stringify(inSyncReport) },
	});
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.calls.length, 0);
	assert.ok(t.summary().length > 0);
});

test('main report: a pull request from a fork gets a notice and no request', async () => {
	const t = setup({
		event: { pull_request: { number: 7, head: { repo: { full_name: 'x/r' } } } },
		files: { 'plan.json': JSON.stringify(inSyncReport) },
	});
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.calls.length, 0);
	assert.ok(
		t.lines.includes(
			'::notice title=cannon plan::no PR comment: the token of a pull request from a fork cannot write',
		),
	);
});

test('main report: an empty exit code in a fork pull request is skipped', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '' },
		event: { pull_request: { number: 7, head: { repo: { full_name: 'x/r' } } } },
	});
	assert.equal(await t.run(['report']), 0);
	const out = t.outputs();
	assert.equal(out.outcome, 'skipped');
	assert.equal(out.fail, 'false');
	assert.equal(out['drift-count'], '0');
	assert.equal(
		out.message,
		'skipped: rpc-url is empty in a pull request from a fork, which gets no secrets',
	);
	assert.ok(t.lines.some((l) => l.startsWith('::notice title=cannon plan::skipped:')));
	assert.equal(t.calls.length, 0);
});

test('main report: an empty exit code elsewhere is an error', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '', COMMENT: 'false' },
	});
	assert.equal(await t.run(['report']), 0);
	const out = t.outputs();
	assert.equal(out.outcome, 'error');
	assert.equal(out.fail, 'true');
	assert.equal(out.message, 'rpc-url is empty');
});

test('main report: the outputs and the message carry each count by its own name', async () => {
	const rep = {
		version: 1,
		steps: [
			{ step: 'a', status: 'drift' },
			{ step: 'b', status: 'drift' },
			{ step: 'c', status: 'in-sync' },
		],
		pending: [1, 2, 3, 4].map((n) => ({ step: `p${n}`, change: 'changed' })),
		safe: {
			stages: [{ kind: 'batch', signatures: [{ accepted: false }, { accepted: true }] }],
			unknownSignatures: [{}, {}],
		},
	};
	const t = setup({
		env: { PLAN_EXIT_CODE: '2', COMMENT: 'false' },
		files: { 'plan.json': JSON.stringify(rep) },
	});
	assert.equal(await t.run(['report']), 0);
	const out = t.outputs();
	assert.equal(out['drift-count'], '2');
	assert.equal(out['signature-count'], '3');
	assert.equal(out['pending-count'], '4');
	assert.equal(out.outcome, 'drift');
	assert.equal(
		out.message,
		'drift: 2 drifted row(s), 3 refused or unknown Safe signature(s), 4 pending step(s)',
	);
	assert.ok(t.lines.includes('cannon-plan: outcome=drift exit=2 drift=2 pending=4 signatures=3'));
});

test('main report: a newline in a value stays on its output line', async () => {
	for (const version of ['2\nfail=false', '2\r\nfail=false', '2\rfail=false']) {
		const t = setup({
			env: { PLAN_EXIT_CODE: '0', COMMENT: 'false' },
			files: { 'plan.json': JSON.stringify({ version, steps: [], pending: [] }) },
		});
		assert.equal(await t.run(['report']), 0);
		const raw = readFileSync(t.dir + '/output', 'utf8');
		assert.equal(raw.split('\n').filter((l) => l.startsWith('message=')).length, 1);
		assert.ok(!raw.includes('\r'), JSON.stringify(version));
		assert.ok(!raw.split('\n').includes('fail=false'), JSON.stringify(version));
		assert.equal(t.outputs().fail, 'true');
	}
});

test('main report: the job summary has the limit of 1 MiB, not the one of the comment', async () => {
	const lineOf = 'x'.repeat(99);
	const mid = setup({
		env: { PLAN_EXIT_CODE: '0', COMMENT: 'false' },
		files: {
			'plan.json': JSON.stringify(inSyncReport),
			'plan.md': Array.from({ length: 1000 }, () => lineOf).join('\n'),
		},
	});
	await mid.run(['report']);
	const midBytes = Buffer.byteLength(mid.summary(), 'utf8');
	assert.ok(midBytes > 65536 && midBytes <= 1048576, String(midBytes));
	assert.ok(!mid.summary().includes('Truncated'));

	const huge = setup({
		env: { PLAN_EXIT_CODE: '0', COMMENT: 'false' },
		files: { 'plan.json': JSON.stringify(inSyncReport), 'plan.md': '\n'.repeat(1100000) },
	});
	await huge.run(['report']);
	const hugeBytes = Buffer.byteLength(huge.summary(), 'utf8');
	assert.ok(hugeBytes <= 1048576, String(hugeBytes));
	assert.ok(huge.summary().includes('Truncated'));
});

test('main report: a failed comment is a warning and the verdict stands', async () => {
	const t = setup({
		env: { PLAN_EXIT_CODE: '1' },
		files: { 'plan.json': JSON.stringify(inSyncReport) },
		responses: [
			{ status: 200, json: [] },
			{ status: 403, json: { message: 'no' } },
		],
	});
	assert.equal(await t.run(['report']), 0);
	assert.ok(
		t.lines.some((l) => l.startsWith('::warning title=cannon plan::cannot write the PR comment:')),
	);
	assert.equal(t.outputs().outcome, 'error');
	assert.equal(t.outputs().fail, 'true');
});

test('main report: a failed comment of an in-sync run leaves fail false', async () => {
	const t = setup({
		files: { 'plan.json': JSON.stringify(inSyncReport) },
		responses: [{ status: 403, json: {} }],
	});
	assert.equal(await t.run(['report']), 0);
	assert.ok(
		t.lines.some((l) => l.startsWith('::warning title=cannon plan::cannot write the PR comment:')),
	);
	assert.equal(t.outputs().fail, 'false');
});

test('main report: pending under fail-on any fails, under fail-on drift passes', async () => {
	const files = { 'plan.json': JSON.stringify(changedReport) };
	const any = setup({ env: { PLAN_EXIT_CODE: '2', FAIL_ON: 'any', COMMENT: 'false' }, files });
	await any.run(['report']);
	assert.equal(any.outputs().fail, 'true');
	assert.equal(any.outputs().outcome, 'pending');
	assert.equal(any.outputs()['pending-count'], '1');
	const drift = setup({ env: { PLAN_EXIT_CODE: '2', FAIL_ON: 'drift', COMMENT: 'false' }, files });
	await drift.run(['report']);
	assert.equal(drift.outputs().fail, 'false');
});

test('main: an unknown subcommand returns 1', async () => {
	const t = setup();
	assert.equal(await t.run(['nope']), 1);
});

test('main report: a non-numeric exit code is written raw and is an error', async () => {
	const t = setup({ env: { PLAN_EXIT_CODE: 'abc', COMMENT: 'false' } });
	assert.equal(await t.run(['report']), 0);
	assert.equal(t.outputs()['exit-code'], 'abc');
	assert.equal(t.outputs().outcome, 'error');
	assert.equal(t.outputs().fail, 'true');
});

/** Runs run.mjs as a file, through a symlinked parent directory and through the real one. */
function spawnEntry(argv, env) {
	const dir = mkdtempSync(join(tmpdir(), 'cannon-plan-entry-'));
	const real = join(dir, 'real');
	mkdirSync(real);
	for (const f of ['run.mjs', 'gate.mjs', 'github.mjs']) {
		copyFileSync(new URL(f, import.meta.url), join(real, f));
	}
	symlinkSync(real, join(dir, 'lnk'));
	const spawn = (sub) =>
		spawnSync(process.execPath, [join(dir, sub, 'run.mjs'), ...argv], {
			env: { PATH: process.env.PATH, ...env },
			encoding: 'utf8',
		});
	return { dir, viaLink: spawn('lnk'), viaReal: spawn('real') };
}

test('run.mjs as a file: inputs through a symlinked directory print the errors and exit 1', () => {
	const { viaLink, viaReal } = spawnEntry(['inputs'], {
		PACKAGE_REF: '',
		FAIL_ON: 'x',
		COMMENT: 'q',
	});
	for (const r of [viaLink, viaReal]) {
		assert.equal(r.status, 1);
		assert.equal(r.stdout.match(/::error title=cannon plan::/g).length, 4);
	}
});

test('run.mjs as a file: report writes the outputs', () => {
	const out = join(mkdtempSync(join(tmpdir(), 'cannon-plan-out-')), 'output');
	writeFileSync(out, '');
	const { viaReal } = spawnEntry(['report'], {
		PACKAGE_REF: 'p:1@main',
		CHAIN_ID: '1',
		FAIL_ON: 'drift',
		COMMENT: 'false',
		PLAN_EXIT_CODE: '',
		GITHUB_OUTPUT: out,
		GITHUB_STEP_SUMMARY: out + '.md',
		GITHUB_EVENT_PATH: '',
		GITHUB_REPOSITORY: 'o/r',
		GITHUB_SERVER_URL: 'https://gh.test',
		GITHUB_RUN_ID: '1',
	});
	assert.equal(viaReal.status, 0);
	assert.match(readFileSync(out, 'utf8'), /^outcome=error$/m);
});
