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
	const r = await createRunner(cfg({ timeoutMs: 500 }))(['hang']);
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
	expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(1024);
});

test('runs one child at a time', async () => {
	const run = createRunner(cfg());
	const [a, b] = await Promise.all([run(['slow', '300']), run(['slow', '300'])]);
	const end = (s: string) => Number(/end (\d+)/.exec(s)![1]);
	const start = (s: string) => Number(/start (\d+)/.exec(s)![1]);
	expect(start(b.stdout)).toBeGreaterThanOrEqual(end(a.stdout));
});

test('the next call runs after a failed one', async () => {
	const run = createRunner(cfg({ entry: path.join(__dirname, '__fixtures__', 'missing.js') }));
	const [a, b] = await Promise.all([run(['args']), run(['args'])]);
	expect(a.exitCode).toBe(1);
	expect(b.exitCode).toBe(1);
	expect(a.stderr).toContain('missing.js');
});

test('a spawn error is a result, not a rejection', async () => {
	const r = await createRunner(cfg({ cwd: '/nonexistent-dir-for-run-cli' }))(['args']);
	expect(r.exitCode).toBeNull();
	expect(r.stderr).toContain('ENOENT');
});

test('configFromEnv reads CANNON_MCP_TIMEOUT_MS', () => {
	const t = (v?: string) =>
		configFromEnv(v === undefined ? {} : { CANNON_MCP_TIMEOUT_MS: v }, '/w').timeoutMs;
	expect(t('1500')).toBe(1500);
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
