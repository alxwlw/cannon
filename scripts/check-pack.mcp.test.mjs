// The three-package side of scripts/check-pack.mjs: the mcp package has no published reference yet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkSet } from './check-pack.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-pack.mjs');
const V = '0.0.2';

const manifests = () => ({
	builder: { name: '@alxwlw/cannon-builder', version: V },
	cli: {
		name: '@alxwlw/cannon-cli',
		version: V,
		dependencies: { '@usecannon/builder': `npm:@alxwlw/cannon-builder@${V}` },
	},
	mcp: {
		name: '@alxwlw/cannon-mcp',
		version: V,
		dependencies: { '@usecannon/cli': `npm:@alxwlw/cannon-cli@${V}` },
	},
});

const packJson = (name, version, paths) =>
	JSON.stringify([{ name, version, files: paths.map((p) => ({ path: p })) }]);

/** A pack dir of three packages and a reference dir of the two published ones. */
function makeDirs({ mcpFiles = ['package.json', 'dist/index.js', 'bin/cannon-mcp.js'] } = {}) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-pack-mcp-'));
	const pack = path.join(tmp, 'pack');
	const ref = path.join(tmp, 'ref');
	fs.mkdirSync(pack);
	fs.mkdirSync(ref);
	const m = manifests();
	const entry = { main: 'dist/index.js' };
	const full = {
		builder: { ...m.builder, ...entry },
		cli: { ...m.cli, ...entry, bin: { cannon: 'bin/cannon.js' } },
		mcp: { ...m.mcp, ...entry, bin: { 'cannon-mcp': 'bin/cannon-mcp.js' } },
	};
	const files = {
		builder: ['package.json', 'dist/index.js'],
		cli: ['package.json', 'dist/index.js', 'bin/cannon.js'],
		mcp: mcpFiles,
	};
	for (const dir of ['builder', 'cli', 'mcp']) {
		fs.writeFileSync(path.join(pack, `${dir}.package.json`), JSON.stringify(full[dir]));
		fs.writeFileSync(path.join(pack, `${dir}.pack.json`), packJson(full[dir].name, V, files[dir]));
		if (dir !== 'mcp') {
			fs.writeFileSync(
				path.join(ref, `${dir}.pack.json`),
				packJson(full[dir].name, '9.9.9', files[dir]),
			);
		}
	}
	return { tmp, pack, ref };
}

function run(args) {
	const env = { ...process.env };
	delete env.GITHUB_STEP_SUMMARY;
	return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
}

/** Runs the script on a fresh pack dir, optionally changed by `mutate(pack)`, and cleans up. */
function runOn(opts, mutate) {
	const { tmp, pack, ref } = makeDirs(opts);
	try {
		mutate?.(pack, ref);
		const r = run([pack, ref]);
		return { code: r.status, out: r.stdout + r.stderr };
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

test('mcp without a reference passes and says so', () => {
	const r = runOn();
	assert.equal(r.code, 0, r.out);
	const line = r.out.split('\n').find((l) => l.startsWith('@alxwlw/cannon-mcp@'));
	assert.equal(line, `@alxwlw/cannon-mcp@${V}: 3 files; no reference: not published yet`);
	assert.match(r.out, /@alxwlw\/cannon-cli@0\.0\.2: 3 files; reference 9\.9\.9: \+0 -0/);
});

test('a reference of mcp in the reference dir is not read', () => {
	const r = runOn(undefined, (pack, ref) => fs.writeFileSync(path.join(ref, 'mcp.pack.json'), '{'));
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /cannon-mcp@0\.0\.2: 3 files; no reference: not published yet/);
});

test('without a reference dir the mcp line has no reference note', () => {
	const { tmp, pack } = makeDirs();
	try {
		const r = run([pack]);
		assert.equal(r.status, 0, r.stdout + r.stderr);
		assert.doesNotMatch(r.stdout, /reference/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test('a missing reference of a published package still fails', () => {
	const r = runOn(undefined, (pack, ref) => fs.rmSync(path.join(ref, 'cli.pack.json')));
	assert.equal(r.code, 1);
	assert.match(r.out, /cannot read .*cli\.pack\.json/);
});

test('mcp is checked for its bin and main', () => {
	const r = runOn({ mcpFiles: ['package.json', 'dist/index.js'] });
	assert.equal(r.code, 1);
	assert.match(
		r.out,
		/error: @alxwlw\/cannon-mcp: bin\.cannon-mcp bin\/cannon-mcp\.js is not in the tarball/,
	);
	const m = runOn({ mcpFiles: ['package.json', 'bin/cannon-mcp.js'] });
	assert.equal(m.code, 1);
	assert.match(m.out, /error: @alxwlw\/cannon-mcp: main dist\/index\.js is not in the tarball/);
});

test('mcp with a workspace: dependency fails', () => {
	const r = runOn(undefined, (pack) => {
		const f = path.join(pack, 'mcp.package.json');
		const m = JSON.parse(fs.readFileSync(f, 'utf8'));
		m.dependencies['@usecannon/cli'] = 'workspace:*';
		fs.writeFileSync(f, JSON.stringify(m));
	});
	assert.equal(r.code, 1);
	assert.match(
		r.out,
		/error: @alxwlw\/cannon-mcp: dependency @usecannon\/cli: workspace:\* is a workspace: specifier/,
	);
});

test('a missing mcp pack fails', () => {
	const r = runOn(undefined, (pack) => fs.rmSync(path.join(pack, 'mcp.package.json')));
	assert.equal(r.code, 1);
	assert.match(r.out, /cannot read .*mcp\.package\.json/);
});

test('checkSet: mcp depends on the cli of the same version', () => {
	const m = manifests();
	assert.deepEqual(checkSet(m), []);
	m.mcp.dependencies['@usecannon/cli'] = 'npm:@alxwlw/cannon-cli@0.0.1';
	assert.deepEqual(checkSet(m), [
		'mcp depends on npm:@alxwlw/cannon-cli@0.0.1, expected npm:@alxwlw/cannon-cli@0.0.2',
	]);
});

test('checkSet: three versions must be equal', () => {
	const m = manifests();
	m.mcp.version = '0.0.3';
	assert.deepEqual(checkSet(m), ['versions differ: builder 0.0.2, cli 0.0.2, mcp 0.0.3']);
	const c = manifests();
	c.cli.version = '1.0.0';
	assert.match(checkSet(c)[0], /^versions differ: builder 0\.0\.2, cli 1\.0\.0, mcp 0\.0\.2$/);
});

test('checkSet: every name is the published one', () => {
	for (const [key, wrong, expected] of [
		['builder', '@usecannon/builder', '@alxwlw/cannon-builder'],
		['cli', '@usecannon/cli', '@alxwlw/cannon-cli'],
		['mcp', '@usecannon/mcp', '@alxwlw/cannon-mcp'],
	]) {
		const m = manifests();
		m[key].name = wrong;
		assert.deepEqual(checkSet(m), [`${key} name is ${wrong}, expected ${expected}`]);
	}
});
