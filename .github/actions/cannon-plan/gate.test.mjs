import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	COMMENT_LIMIT,
	artifactName,
	checkInputs,
	commentMarker,
	fitBody,
	renderBody,
	verdict,
} from './gate.mjs';

function report({ steps = [], pending = [], safe, summary = {}, ...rest } = {}) {
	return {
		version: 1,
		package: 'p:1@main',
		chainId: 31337,
		block: '1',
		mode: 'record',
		generatedAt: '2026-01-01T00:00:00.000Z',
		summary,
		steps,
		pending,
		safe,
		...rest,
	};
}

const run = (exitCode, rep, failOn = 'drift') => verdict({ exitCode, report: rep, failOn });
const changed = { step: 'invoke.setCount', change: 'changed' };

test('verdict: exit 0 is in sync', () => {
	const v = run(0, report());
	assert.equal(v.outcome, 'in-sync');
	assert.equal(v.fail, false);
	assert.equal(v.message, 'in sync: nothing drifted, nothing is pending');
});

test('verdict: exit 2 with only pending passes fail-on drift and fails fail-on any', () => {
	const rep = report({ pending: [changed] });
	const d = run(2, rep, 'drift');
	const a = run(2, rep, 'any');
	assert.equal(d.outcome, 'pending');
	assert.equal(a.outcome, 'pending');
	assert.equal(d.pending, 1);
	assert.equal(d.fail, false);
	assert.equal(a.fail, true);
	assert.equal(
		d.message,
		'pending: 1 step(s) the cannonfile adds, changes or removes, or the record did not execute; nothing drifted',
	);
});

test('verdict: added and removed steps are pending, may-change is not', () => {
	const v = run(
		2,
		report({
			pending: [
				{ step: 'a', change: 'added' },
				{ step: 'b', change: 'removed' },
				{ step: 'c', change: 'may-change' },
			],
		}),
	);
	assert.equal(v.outcome, 'pending');
	assert.equal(v.pending, 2);
});

test('verdict: a not-executed step is pending, like an added one', () => {
	const v = verdict({
		exitCode: 2,
		report: report({ pending: [{ step: 'invoke.x', change: 'not-executed' }] }),
		failOn: 'drift',
	});
	assert.equal(v.outcome, 'pending');
	assert.equal(v.pending, 1);
	assert.equal(v.fail, false);
});

test('verdict: may-change alone is not pending', () => {
	const v = run(2, report({ pending: [{ change: 'may-change' }] }));
	assert.equal(v.outcome, 'drift');
	assert.equal(v.pending, 0);
});

test('verdict: exit 2 with a drift row fails fail-on drift', () => {
	const v = run(2, report({ steps: [{ status: 'drift' }] }));
	assert.equal(v.outcome, 'drift');
	assert.equal(v.drift, 1);
	assert.equal(v.fail, true);
});

test('verdict: a conflicting orphan counts as a drift', () => {
	const v = run(
		2,
		report({ steps: [{ status: 'orphan', orphan: { effect: 'x', conflicting: true } }] }),
	);
	assert.equal(v.drift, 1);
	assert.equal(v.outcome, 'drift');
});

test('verdict: exit 2 with a refused Safe signature and pending fails fail-on drift', () => {
	const safe = {
		stages: [
			{ kind: 'batch', signatures: [{ accepted: false }, { accepted: false }, { accepted: true }] },
		],
		unknownSignatures: [],
	};
	const v = run(
		2,
		report({ safe, pending: [changed, { change: 'added' }, { change: 'removed' }] }),
	);
	assert.equal(v.outcome, 'drift');
	assert.equal(v.drift, 0);
	assert.equal(v.signatures, 2);
	assert.equal(v.pending, 3);
	assert.equal(v.fail, true);
	assert.equal(
		v.message,
		'drift: 0 drifted row(s), 2 refused or unknown Safe signature(s), 3 pending step(s)',
	);
});

test('verdict: accepted Safe signatures do not count', () => {
	const safe = {
		stages: [{ kind: 'batch', signatures: [{ accepted: true }, { accepted: true }] }],
		unknownSignatures: [],
	};
	const v = run(2, report({ safe, pending: [changed] }));
	assert.equal(v.signatures, 0);
	assert.equal(v.outcome, 'pending');
});

test('verdict: every refused signature of a batch counts, one lacking accepted too', () => {
	const safe = {
		stages: [
			{ kind: 'batch', signatures: [{ accepted: false }, { accepted: false }, {}] },
			{ kind: 'signer', signatures: [{ accepted: false }] },
		],
		unknownSignatures: [],
	};
	const v = run(2, report({ safe }));
	assert.equal(v.signatures, 3);
	assert.equal(v.outcome, 'drift');
});

test('verdict: countReasons counts the refused signatures of nested batches', () => {
	const batch = (...accepted) => ({
		kind: 'batch',
		signatures: accepted.map((a) => ({ accepted: a })),
	});
	const safe = {
		stages: [
			{ kind: 'timelock', schedule: batch(true), execute: batch(false) },
			{ kind: 'timelock', schedule: null, execute: { kind: 'send', command: 'cast send' } },
			{ kind: 'timelock', schedule: null, execute: null },
		],
		unknownSignatures: [],
	};
	const v = run(2, report({ safe }));
	assert.equal(v.outcome, 'drift');
	assert.equal(v.signatures, 1);
	assert.equal(v.fail, true);
});

test('verdict: a refused signature under a schedule batch makes drift, not pending', () => {
	const safe = {
		stages: [
			{
				kind: 'timelock',
				schedule: { kind: 'batch', signatures: [{ accepted: false }] },
				execute: null,
			},
		],
		unknownSignatures: [],
	};
	const v = run(2, report({ safe, pending: [{ change: 'added' }] }));
	assert.equal(v.outcome, 'drift');
	assert.equal(v.signatures, 1);
	assert.equal(v.pending, 1);
	assert.equal(v.fail, true);
});

test('verdict: a report without version is accepted', () => {
	const noVersion = report({ pending: [changed] });
	delete noVersion.version;
	assert.equal(run(0, report({ version: undefined })).outcome, 'in-sync');
	assert.equal(run(2, noVersion).outcome, 'pending');
});

test('verdict: exit 0 without plan.json is an error at any fail-on', () => {
	for (const failOn of ['drift', 'any']) {
		const v = run(0, null, failOn);
		assert.equal(v.outcome, 'error');
		assert.equal(v.fail, true);
		assert.equal(
			v.message,
			'the CLI exited 0 but wrote no plan.json: it did not run a plan (is cli-command the CLI of the fork?)',
		);
	}
});

test('verdict: exit 0 is in sync even with a drift row in the report', () => {
	const v = run(0, report({ steps: [{ status: 'drift' }] }));
	assert.equal(v.outcome, 'in-sync');
	assert.equal(v.fail, false);
});

test('verdict: every unknown Safe signature counts', () => {
	const v = run(2, report({ safe: { stages: [], unknownSignatures: [{}, {}] } }));
	assert.equal(v.signatures, 2);
	assert.equal(v.outcome, 'drift');
});

test('verdict: exit 2 with no reason in plan.json is a drift', () => {
	const v = run(2, report());
	assert.equal(v.outcome, 'drift');
	assert.equal(v.fail, true);
	assert.match(v.message, /treated as a drift/);
});

test('verdict: exit 1 is an error even with drift rows in plan.json', () => {
	for (const failOn of ['drift', 'any']) {
		const v = run(1, report({ steps: [{ status: 'drift' }] }), failOn);
		assert.equal(v.outcome, 'error');
		assert.equal(v.fail, true);
		assert.equal(v.drift, 1);
		assert.match(v.message, /exit 1.*not a drift/);
	}
});

test('verdict: exit 2 without plan.json is an error', () => {
	const v = run(2, null);
	assert.equal(v.outcome, 'error');
	assert.equal(v.fail, true);
	assert.deepEqual([v.drift, v.pending, v.signatures], [0, 0, 0]);
});

test('verdict: an exit code from a signal is an error', () => {
	const v = run(137, report());
	assert.equal(v.outcome, 'error');
	assert.match(v.message, /exit 137/);
});

test('verdict: an unknown plan.json version is an error', () => {
	const v = run(0, report({ version: 2 }));
	assert.equal(v.outcome, 'error');
	assert.equal(v.fail, true);
	assert.match(v.message, /version 2 is not supported/);
});

test('verdict: a bad fail-on throws', () => {
	assert.throws(
		() => run(0, report(), 'pending'),
		/fail-on must be "drift" or "any", got "pending"/,
	);
});

test('fitBody: a body within the limit is returned as is', () => {
	assert.equal(fitBody('abc\n', 4, '!'), 'abc\n');
});

test('fitBody: cuts at the last whole line and appends the tail', () => {
	assert.equal(fitBody('a\nbb\nccc\n', 8, '!'), 'a\nbb\n!');
});

test('fitBody: never splits a code point', () => {
	assert.equal(fitBody('я'.repeat(10), 7, ''), 'яяя');
	assert.equal(fitBody('😀'.repeat(10), 7, ''), '😀');
});

test('fitBody: the result never exceeds the limit', () => {
	const text = Array.from({ length: 100000 }, () => '| row | ✓ |').join('\n');
	const tail = '\n_cut_\n';
	const out = fitBody(text, COMMENT_LIMIT, tail);
	assert.ok(Buffer.byteLength(out, 'utf8') <= 65536);
	assert.ok(out.endsWith(tail));
	assert.ok(!out.includes('�'));
});

test('fitBody: a tail exactly at the limit is allowed', () => {
	assert.equal(fitBody('abcdef', 4, 'xxxx'), 'xxxx');
});

test('fitBody: a tail longer than the limit throws', () => {
	assert.throws(() => fitBody('abcdef', 3, 'long tail'));
});

test('commentMarker: with and without a chain id', () => {
	assert.equal(
		commentMarker('examples-plan-gate:0.0.1@main', '31337'),
		'<!-- cannon-plan:examples-plan-gate:0.0.1@main@31337 -->',
	);
	assert.equal(
		commentMarker('examples-plan-gate:0.0.1@main', ''),
		'<!-- cannon-plan:examples-plan-gate:0.0.1@main -->',
	);
});

const urlRun = 'https://example.test/run/1';
const verdictOf = run(0, report());

test('renderBody: keeps the marker on the first line when the report is cut', () => {
	const marker = commentMarker('x:1@main', '31337');
	const body = renderBody({
		marker,
		verdict: verdictOf,
		markdown: 'x'.repeat(70000),
		runUrl: urlRun,
		artifact: 'cannon-plan-x',
		limit: COMMENT_LIMIT,
	});
	assert.equal(body.split('\n')[0], marker);
	assert.ok(body.includes('`cannon-plan-x`'));
	assert.ok(body.includes(urlRun));
	assert.ok(Buffer.byteLength(body, 'utf8') <= COMMENT_LIMIT);
});

test('renderBody: an error without a report points to the run log', () => {
	const body = renderBody({
		verdict: run(1, null),
		markdown: null,
		runUrl: urlRun,
		artifact: 'a',
		limit: COMMENT_LIMIT,
	});
	assert.ok(body.includes('No report was written: see the [run log](https://example.test/run/1).'));
	assert.ok(body.startsWith('### cannon plan: `error`\n\nthe run failed (exit 1)'));
});

test('renderBody: an empty report is kept, not replaced by the run log line', () => {
	const body = renderBody({
		verdict: verdictOf,
		markdown: '',
		runUrl: urlRun,
		artifact: 'a',
		limit: COMMENT_LIMIT,
	});
	assert.ok(!body.includes('No report was written'));
});

test('artifactName: replaces characters an artifact name refuses', () => {
	assert.equal(
		artifactName('examples-plan-gate:0.0.1@main', '31337'),
		'cannon-plan-examples-plan-gate-0.0.1-main-31337',
	);
	assert.equal(artifactName('a/b"c', ''), 'cannon-plan-a-b-c');
});

const okInputs = {
	packageRef: 'p:1@main',
	failOn: 'drift',
	cliVersion: '1.2.3',
	cliCommand: '',
	comment: 'true',
};

test('checkInputs: accepts an exact prerelease version', () => {
	assert.deepEqual(checkInputs({ ...okInputs, cliVersion: '2.26.1-nonce.5' }), []);
});

test('checkInputs: refuses ranges, dist-tags and partial versions', () => {
	for (const cliVersion of ['^2.26.1', 'latest', 'nonce', '2.26']) {
		const errors = checkInputs({ ...okInputs, cliVersion });
		assert.equal(errors.length, 1, cliVersion);
		assert.match(errors[0], /cli-version must be an exact version/);
	}
});

test('checkInputs: refuses a range that starts with an exact version', () => {
	for (const cliVersion of ['1.2.3 || 2.0.0', '1.2.3 - 2.0.0', '1.2.3\n']) {
		const errors = checkInputs({ ...okInputs, cliVersion });
		assert.equal(errors.length, 1, JSON.stringify(cliVersion));
		assert.match(errors[0], /cli-version must be an exact version/);
	}
});

test('checkInputs: one of cli-version and cli-command', () => {
	assert.deepEqual(checkInputs({ ...okInputs, cliCommand: 'cannon' }), [
		'set cli-version or cli-command, not both',
	]);
	assert.deepEqual(checkInputs({ ...okInputs, cliVersion: '' }), [
		'set cli-version (an exact version of @alxwlw/cannon-cli that has cannon plan) or cli-command',
	]);
});

test('checkInputs: package-ref, fail-on and comment', () => {
	assert.deepEqual(checkInputs({ ...okInputs, packageRef: '', failOn: 'x', comment: 'yes' }), [
		'package-ref is required',
		'fail-on must be "drift" or "any", got "x"',
		'comment must be "true" or "false", got "yes"',
	]);
});
