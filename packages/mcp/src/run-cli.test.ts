import fs from 'node:fs';
import path from 'node:path';
import {
	DEFAULT_TIMEOUT_MS,
	MAX_OUTPUT_BYTES,
	childEnv,
	configFromEnv,
	createRunner,
	resolveCliEntry,
	type RunnerConfig,
} from './run-cli';

const FAKE = path.join(__dirname, '__fixtures__', 'fake-cli.js');

const cfg = (over: Partial<RunnerConfig> = {}): RunnerConfig => ({
	entry: FAKE,
	cwd: process.cwd(),
	env: childEnv(process.env),
	timeoutMs: 10_000,
	maxOutputBytes: MAX_OUTPUT_BYTES,
	killGraceMs: 500,
	...over,
});

const isAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code !== 'ESRCH';
	}
};

const waitUntil = async (cond: () => boolean, ms: number) => {
	const deadline = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error('waitUntil timed out');
		await new Promise((r) => setTimeout(r, 25));
	}
};

test('passes the argv to the cli entry unchanged', async () => {
	const r = await createRunner(cfg())(['args', 'a b', '$(id)', '"q"']);
	expect(JSON.parse(r.stdout)).toEqual(['a b', '$(id)', '"q"']);
});

test('drops every PRIVATE_KEY variable from the child environment', async () => {
	const env = childEnv({
		CANNON_PRIVATE_KEY: 'k1',
		PRIVATE_KEY: 'k2',
		deployer_private_key: 'k3',
		CANNON_DIRECTORY: '/x',
		PATH: process.env.PATH,
	});
	expect(Object.keys(env).filter((k) => /private_key/i.test(k))).toEqual([]);
	const seen = JSON.parse((await createRunner(cfg({ env }))(['env'])).stdout);
	expect(seen).toMatchObject({ CANNON_DIRECTORY: '/x', NO_COLOR: '1', FORCE_COLOR: '0' });
	expect(Object.keys(seen).filter((k) => /private_key/i.test(k))).toEqual([]);
});

test('returns the exit code, stdout and stderr', async () => {
	expect(await createRunner(cfg())(['exit', '3'])).toMatchObject({
		exitCode: 3,
		stdout: 'out',
		stderr: 'err',
		timedOut: false,
		aborted: false,
		overflow: false,
	});
});

test('kills the whole process group on timeout', async () => {
	const r = await createRunner(cfg({ timeoutMs: 1_000 }))(['hang']);
	expect(r.timedOut).toBe(true);
	const grandchild = Number(r.stdout.trim());
	expect(grandchild).toBeGreaterThan(0);
	await waitUntil(() => !isAlive(grandchild), 3_000);
});

test('aborts on the signal', async () => {
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 200);
	expect(await createRunner(cfg())(['hang'], { signal: ac.signal })).toMatchObject({
		aborted: true,
		timedOut: false,
	});
});

test('stops a child that was already aborted', async () => {
	const ac = new AbortController();
	ac.abort();
	expect(await createRunner(cfg())(['hang'], { signal: ac.signal })).toMatchObject({
		aborted: true,
		timedOut: false,
	});
});

test('stops a child that prints more than the limit', async () => {
	const r = await createRunner(cfg({ maxOutputBytes: 1024 }))(['flood']);
	expect(r.overflow).toBe(true);
	expect(r.timedOut).toBe(false);
	// flood never stops by itself, so only the runner can have ended it
	expect(r).toMatchObject({ exitCode: null, signal: 'SIGTERM' });
	expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(1024);
});

test('escalates to SIGKILL for a child and a grandchild that ignore SIGTERM', async () => {
	const r = await createRunner(cfg({ timeoutMs: 1_000, killGraceMs: 300 }))(['hang-deaf']);
	expect(r).toMatchObject({ timedOut: true, signal: 'SIGKILL' });
	await waitUntil(() => !isAlive(Number(r.stdout.trim())), 3_000);
});

test('kills a grandchild that outlives the child after SIGTERM', async () => {
	const r = await createRunner(cfg({ timeoutMs: 1_000, killGraceMs: 300 }))(['orphan']);
	expect(r.timedOut).toBe(true);
	const grandchild = Number(r.stdout.trim());
	expect(grandchild).toBeGreaterThan(0);
	await waitUntil(() => !isAlive(grandchild), 3_000);
});

test('keeps the first reason when a second one comes after it', async () => {
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 500);
	const r = await createRunner(cfg({ maxOutputBytes: 1024, killGraceMs: 300 }))(['chatter'], {
		signal: ac.signal,
	});
	expect(r).toMatchObject({ aborted: true, overflow: false, timedOut: false });
});

test('starts the cli with the node flags of its shebang', async () => {
	const r = await createRunner(cfg())(['execArgv']);
	expect(JSON.parse(r.stdout)).toEqual(['--enable-source-maps', '--max-old-space-size=8192']);
});

test('stopAll kills the running child and its group at once', async () => {
	const run = createRunner(cfg());
	const p = run(['hang']);
	await new Promise((r) => setTimeout(r, 1_000));
	run.stopAll();
	const r = await p;
	expect(r).toMatchObject({ signal: 'SIGKILL', timedOut: false, aborted: false });
	const grandchild = Number(r.stdout.trim());
	expect(grandchild).toBeGreaterThan(0);
	await waitUntil(() => !isAlive(grandchild), 3_000);
});

test('stopAll with nothing running does nothing', () => {
	expect(() => createRunner(cfg()).stopAll()).not.toThrow();
});

test('runs one child at a time', async () => {
	const run = createRunner(cfg());
	const [a, b] = await Promise.all([run(['slow', '300']), run(['slow', '300'])]);
	const end = (s: string) => Number(/end (\d+)/.exec(s)![1]);
	const start = (s: string) => Number(/start (\d+)/.exec(s)![1]);
	expect(start(b.stdout)).toBeGreaterThanOrEqual(end(a.stdout));
});

test('the next call runs after a call whose promise rejected', async () => {
	const run = createRunner(cfg());
	const boom = new Error('boom');
	const bad = {
		get signal(): AbortSignal {
			throw boom;
		},
	};
	await expect(run(['args'], bad)).rejects.toBe(boom);
	expect(JSON.parse((await run(['args', 'ok'])).stdout)).toEqual(['ok']);
});

test('a missing entry is a result with the cli error', async () => {
	const r = await createRunner(cfg({ entry: path.join(__dirname, '__fixtures__', 'missing.js') }))([
		'args',
	]);
	expect(r.exitCode).toBe(1);
	expect(r.stderr).toContain('missing.js');
});

test('a spawn error is a result, not a rejection', async () => {
	const r = await createRunner(cfg({ cwd: '/nonexistent-dir-for-run-cli' }))(['args']);
	expect(r.exitCode).toBeNull();
	expect(r.stderr).toContain('ENOENT');
});

test.each([
	['a NUL byte', 'a\u0000b', 'ERR_INVALID_ARG_VALUE'],
	['an argument over 128 KiB', 'x'.repeat(200 * 1024), 'E2BIG'],
])('%s is a result, and the next call runs', async (_n, arg, code) => {
	const run = createRunner(cfg());
	const r = await run(['args', arg]);
	expect(r.exitCode).toBeNull();
	expect(r.stderr).toContain(code);
	expect(JSON.parse((await run(['args', 'ok'])).stdout)).toEqual(['ok']);
});

test('configFromEnv reads CANNON_MCP_TIMEOUT_MS', () => {
	const t = (v?: string) =>
		configFromEnv(v === undefined ? {} : { CANNON_MCP_TIMEOUT_MS: v }, '/w').timeoutMs;
	expect(t('1500')).toBe(1500);
	expect(t('2147483647')).toBe(2147483647);
	expect(t('2147483648')).toBe(DEFAULT_TIMEOUT_MS);
	expect(t('3000000000')).toBe(600000);
	for (const bad of ['abc', '0', '-5', '']) expect(t(bad)).toBe(DEFAULT_TIMEOUT_MS);
	expect(t()).toBe(600000);
	const c = configFromEnv({ CANNON_PRIVATE_KEY: 'k', PRIVATE_KEY: 'k', PATH: 'p' }, '/w');
	expect(Object.keys(c.env).filter((k) => /PRIVATE_KEY/i.test(k))).toEqual([]);
	expect(c.env.PATH).toBe('p');
});

test('resolveCliEntry', () => {
	expect(resolveCliEntry({ CANNON_MCP_CLI: 'x/cli.js' }, '/w')).toBe('/w/x/cli.js');
	const entry = resolveCliEntry({}, '/w');
	expect(entry.endsWith(path.join('packages', 'cli', 'bin', 'cannon.js'))).toBe(true);
	expect(fs.existsSync(entry)).toBe(true);
});
