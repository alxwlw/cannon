import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-node-major.mjs');
const major = process.versions.node.split('.')[0];
const other = String(Number(major) + 1);

// This suite itself runs inside `root:test`, so both variables are dropped from the inherited
// environment and every case states its own.
function run(vars) {
	const env = { ...process.env };
	delete env.CI;
	delete env.EXPECTED_NODE_MAJOR;
	return spawnSync(process.execPath, [script], { env: { ...env, ...vars }, encoding: 'utf8' });
}

test('the expected major passes and is printed', () => {
	const r = run({ EXPECTED_NODE_MAJOR: major, CI: 'true' });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout, `node ${process.version}, expected major ${major}\n`);
});

test('another major fails and names both', () => {
	const r = run({ EXPECTED_NODE_MAJOR: other });
	assert.equal(r.status, 1);
	assert.ok(r.stderr.includes(process.version), r.stderr);
	assert.ok(r.stderr.includes(`major ${other}`), r.stderr);
});

test('CI without an expected major fails', () => {
	const r = run({ CI: 'true' });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /EXPECTED_NODE_MAJOR is not set/);
});

test('a local run without an expected major passes', () => {
	const r = run({});
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout, `node ${process.version}, no expected major\n`);
});

test('an empty expected major counts as none', () => {
	const r = run({ EXPECTED_NODE_MAJOR: '', CI: 'true' });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /EXPECTED_NODE_MAJOR is not set/);
});

test('a version range is not a major', () => {
	const r = run({ EXPECTED_NODE_MAJOR: `${major}.x` });
	assert.equal(r.status, 1);
	assert.ok(r.stderr.includes(`${major}.x`), r.stderr);
});
