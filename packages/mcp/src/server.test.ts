import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, mask, toCallToolResult } from './server';
import type { RunResult, Runner } from './run-cli';

const FIXTURE = path.join(__dirname, '__fixtures__', 'tools-list.json');
const RPC = 'https://rpc.example/v3/KEY';
const ok: RunResult = {
	exitCode: 0,
	signal: null,
	stdout: '{}',
	stderr: '',
	timedOut: false,
	aborted: false,
	overflow: false,
};

let runner: jest.Mock<Promise<RunResult>, Parameters<Runner>>;
let client: Client;

async function connect(
	env: NodeJS.ProcessEnv = {},
	over: { timeoutMs?: number; maxOutputBytes?: number; urlSecrets?: string[] } = {},
) {
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await createServer({
		runner,
		env,
		version: '0.0.0-test',
		timeoutMs: 600_000,
		maxOutputBytes: 4_194_304,
		...over,
	}).connect(st);
	client = new Client({ name: 'test', version: '0' });
	await client.connect(ct);
}

type Req = Parameters<Client['callTool']>[0];
const call = (req: Req) =>
	client.callTool(req).then(
		(r) => r,
		(e) => ({ thrown: String(e) }),
	);
const isErrorOutcome = (o: unknown) =>
	'thrown' in (o as object) || (o as { isError?: boolean }).isError === true;
const text = (r: unknown) =>
	(r as { content: { type: string; text: string }[] }).content.map((c) => c.text).join('\n');
const planReq = (extra: Record<string, unknown> = {}): Req => ({
	name: 'cannon_plan',
	arguments: { packageRef: 'pkg:1.0.0@main', rpcUrl: RPC, ...extra },
});

beforeEach(async () => {
	runner = jest.fn<Promise<RunResult>, Parameters<Runner>>().mockResolvedValue(ok);
	await connect();
});

afterEach(async () => {
	await client.close();
});

test('tools/list has exactly the five names', async () => {
	const { tools } = await client.listTools();
	expect(tools.map((t) => t.name)).toEqual([
		'cannon_plan',
		'cannon_inspect',
		'cannon_build_dry_run',
		'cannon_decode',
		'cannon_trace',
	]);
});

test('tools/list matches the committed fixture', async () => {
	const { tools } = await client.listTools();
	if (process.env.WRITE_TOOLS_LIST === '1') {
		writeFileSync(FIXTURE, JSON.stringify(tools, null, '\t') + '\n');
	}
	expect(tools).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
});

test.each([
	'cannon_publish',
	'cannon_unpublish',
	'cannon_register',
	'cannon_publishers',
	'cannon_build',
])('an unregistered tool is rejected and nothing runs: %s', async (name) => {
	const outcome = await call({ name, arguments: {} });
	expect(JSON.stringify(outcome)).toMatch(new RegExp(`${name}.*not found|not found.*${name}`));
	expect(runner).not.toHaveBeenCalled();
});

test.each([{ privateKey: '0x' + '22'.repeat(32) }, { dryRun: false }])(
	'extra fields are rejected and nothing runs: %j',
	async (extra) => {
		const outcome = await call({
			name: 'cannon_build_dry_run',
			arguments: { cannonfile: 'cannonfile.toml', rpcUrl: RPC, ...extra },
		});
		expect(isErrorOutcome(outcome)).toBe(true);
		expect(runner).not.toHaveBeenCalled();
	},
);

test('a tool that needs an rpc fails without one and nothing runs', async () => {
	const r = await client.callTool({
		name: 'cannon_plan',
		arguments: { packageRef: 'pkg:1.0.0@main' },
	});
	expect(r.isError).toBe(true);
	expect(text(r)).toBe(
		'cannon_plan needs an RPC: pass rpcUrl or set CANNON_RPC_URL for the server',
	);
	expect(runner).not.toHaveBeenCalled();
});

test('takes the rpc from CANNON_RPC_URL when the input has none', async () => {
	await client.close();
	await connect({ CANNON_RPC_URL: 'http://env.example:8545' });
	await client.callTool({ name: 'cannon_plan', arguments: { packageRef: 'pkg:1.0.0@main' } });
	expect(runner.mock.calls[0][0]).toEqual([
		'plan',
		'pkg:1.0.0@main',
		'--json',
		'--rpc-url',
		'http://env.example:8545',
	]);
});

test('an input rpcUrl wins over CANNON_RPC_URL', async () => {
	await client.close();
	await connect({ CANNON_RPC_URL: 'http://env.example:8545' });
	await client.callTool(planReq());
	expect(runner.mock.calls[0][0]).toContain(RPC);
	expect(runner.mock.calls[0][0]).not.toContain('http://env.example:8545');
});

test('a CANNON_RPC_URL that is not an url fails and nothing runs', async () => {
	await client.close();
	await connect({ CANNON_RPC_URL: 'ftp://env.example' });
	const r = await client.callTool({
		name: 'cannon_plan',
		arguments: { packageRef: 'pkg:1.0.0@main' },
	});
	expect(r.isError).toBe(true);
	expect(text(r)).toBe('CANNON_RPC_URL is not an http(s) or ws(s) url');
	expect(runner).not.toHaveBeenCalled();
});

test('a tool without an rpc runs with no rpc even when CANNON_RPC_URL is bad', async () => {
	await client.close();
	await connect({ CANNON_RPC_URL: 'ftp://env.example' });
	const r = await client.callTool({
		name: 'cannon_inspect',
		arguments: { packageRef: 'pkg:1.0.0' },
	});
	expect(r.isError).toBeFalsy();
	expect(runner.mock.calls[0][0]).toEqual(['inspect', 'pkg:1.0.0', '--out', 'deploy-json']);
});

test('plan exit 2 is a report, not an error', async () => {
	runner.mockResolvedValueOnce({ ...ok, exitCode: 2, stdout: '{"version":1}' });
	const r = await client.callTool(planReq());
	expect(r.isError).toBeFalsy();
	expect(r.content).toEqual([
		{ type: 'text', text: 'cannon plan exited with 2: drift or pending changes' },
		{ type: 'text', text: '{"version":1}' },
	]);
});

test('exit 2 of another command is an error', async () => {
	runner.mockResolvedValueOnce({ ...ok, exitCode: 2, stdout: 'x' });
	const r = await client.callTool({ name: 'cannon_inspect', arguments: { packageRef: 'p:1' } });
	expect(r.isError).toBe(true);
	expect(text(r)).toBe('cannon inspect exited with 2\n\nstdout (tail):\nx');
});

test('exit 0 returns stdout', async () => {
	runner.mockResolvedValueOnce({ ...ok, stdout: '{"a":1}' });
	const r = await client.callTool(planReq());
	expect(r.isError).toBeFalsy();
	expect(r.content).toEqual([{ type: 'text', text: '{"a":1}' }]);
});

test('plan exit 1 is an error with the stderr tail', async () => {
	runner.mockResolvedValueOnce({
		...ok,
		exitCode: 1,
		stdout: '',
		stderr: 'x'.repeat(9000) + 'END',
	});
	const r = await client.callTool(planReq());
	expect(r.isError).toBe(true);
	expect(text(r).startsWith('cannon plan exited with 1\n\nstderr (tail):\n')).toBe(true);
	expect(text(r).endsWith('END')).toBe(true);
	expect(text(r).length).toBe('cannon plan exited with 1\n\nstderr (tail):\n'.length + 8000);
});

test('the stdout tail is the last 4000 characters', async () => {
	runner.mockResolvedValueOnce({ ...ok, exitCode: 1, stdout: 'a'.repeat(5000) + 'Z' });
	const r = await client.callTool(planReq());
	const t = text(r);
	expect(t.startsWith('cannon plan exited with 1\n\nstdout (tail):\n')).toBe(true);
	expect(t.length).toBe('cannon plan exited with 1\n\nstdout (tail):\n'.length + 4000);
	expect(t.endsWith('aZ')).toBe(true);
});

test('masks the rpc url in stdout and stderr', async () => {
	const secret = 'https://rpc.example/v3/SECRETKEY';
	runner.mockResolvedValueOnce({
		...ok,
		exitCode: 1,
		stdout: `Resolving connection to ${secret}`,
		stderr: `failed: ${secret}`,
	});
	const r = await client.callTool({
		name: 'cannon_trace',
		arguments: { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 1, rpcUrl: secret },
	});
	expect(JSON.stringify(r)).not.toContain('SECRETKEY');
	expect(text(r)).toContain('<rpc-url>');
});

test('masks the rpc url of CANNON_RPC_URL too', async () => {
	await client.close();
	await connect({ CANNON_RPC_URL: 'http://env.example:8545/K3Y' });
	runner.mockResolvedValueOnce({ ...ok, stdout: 'at http://env.example:8545/K3Y done' });
	const r = await client.callTool({ name: 'cannon_plan', arguments: { packageRef: 'p:1' } });
	expect(text(r)).toBe('at <rpc-url> done');
});

test('masks the URLs the CLI resolves by itself', async () => {
	await client.close();
	await connect({}, { urlSecrets: ['http://reg.example/v3/K9', 'https://ipfs.example/I7'] });
	runner.mockResolvedValueOnce({
		...ok,
		exitCode: 1,
		stdout: 'ipfs https://ipfs.example/I7 ok',
		stderr: 'URL: http://reg.example/v3/K9\nDetails: fetch failed',
	});
	const r = await client.callTool({
		name: 'cannon_inspect',
		arguments: { packageRef: 'nosuch-pkg:1.0.0@main', chainId: 1 },
	});
	expect(JSON.stringify(r)).not.toContain('K9');
	expect(JSON.stringify(r)).not.toContain('I7');
	expect(text(r)).toContain('URL: <rpc-url>\nDetails: fetch failed');
	expect(text(r)).toContain('ipfs <rpc-url> ok');
});

test('a public link that is not a secret stays readable', async () => {
	await client.close();
	await connect({}, { urlSecrets: ['http://reg.example/v3/K9'] });
	runner.mockResolvedValueOnce({
		...ok,
		stdout: 'see https://docs.example/guide and http://reg.example/v3/K9',
	});
	const r = await client.callTool({
		name: 'cannon_plan',
		arguments: { packageRef: 'p:1', rpcUrl: RPC },
	});
	expect(text(r)).toBe('see https://docs.example/guide and <rpc-url>');
});

test('masks a secret cut at the end of the output', () => {
	const secrets = ['https://rpc.example/v3/SECRETKEY'];
	const cut = mask('… to https://rpc.example/v3/SEC', secrets);
	expect(cut.endsWith('<rpc-url>')).toBe(true);
	expect(cut).not.toContain('rpc.example/v3/SEC');
	expect(mask('… htt', secrets)).toBe('… htt');
	expect(mask('a b https://r', secrets)).toBe('a b <rpc-url>');
});

test('mask replaces every occurrence and ignores empty secrets', () => {
	expect(mask('a S b S', ['', 'S'])).toBe('a <rpc-url> b <rpc-url>');
	expect(mask('plain', [])).toBe('plain');
});

test('strips ANSI escapes', async () => {
	runner.mockResolvedValueOnce({ ...ok, stdout: '\u001b[32mok\u001b[39m' });
	const r = await client.callTool(planReq());
	expect(text(r)).toBe('ok');
});

test.each([
	[
		'timedOut',
		{ timedOut: true, exitCode: null, signal: 'SIGKILL' as const },
		'cannon plan timed out after 1234 ms',
	],
	[
		'aborted',
		{ aborted: true, exitCode: null, signal: 'SIGTERM' as const },
		'cannon plan was cancelled',
	],
	[
		'overflow',
		{ overflow: true, exitCode: null, signal: 'SIGKILL' as const },
		'cannon plan printed more than 99 bytes and was stopped',
	],
	['signal', { exitCode: null, signal: 'SIGKILL' as const }, 'cannon plan was killed by SIGKILL'],
])('names the reason of a stopped run: %s', async (_n, part, line) => {
	await client.close();
	await connect({}, { timeoutMs: 1234, maxOutputBytes: 99 });
	runner.mockResolvedValueOnce({ ...ok, stdout: '', ...part });
	const r = await client.callTool(planReq());
	expect(r.isError).toBe(true);
	expect(text(r)).toBe(line);
});

test('toCallToolResult masks the reason tails', () => {
	const r = toCallToolResult(
		'plan',
		{ ...ok, exitCode: 1, stdout: '', stderr: 'bad SEKRET' },
		['SEKRET'],
		{
			timeoutMs: 1,
			maxOutputBytes: 1,
		},
	);
	expect(r.content).toEqual([
		{ type: 'text', text: 'cannon plan exited with 1\n\nstderr (tail):\nbad <rpc-url>' },
	]);
});

test('a runner exception is an error and the server keeps serving', async () => {
	runner.mockRejectedValueOnce(new Error('spawn failed for ' + RPC));
	const r = await client.callTool(planReq());
	expect(r.isError).toBe(true);
	expect(text(r)).toBe('spawn failed for <rpc-url>');
	runner.mockResolvedValueOnce({ ...ok, stdout: 'again' });
	expect(text(await client.callTool(planReq()))).toBe('again');
});

test('passes an abort signal to the runner', async () => {
	await client.callTool(planReq());
	expect(runner.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
});

test('an overflow with exit code 0 is still an error', async () => {
	runner.mockResolvedValueOnce({ ...ok, overflow: true });
	const r = await client.callTool(planReq());
	expect(r.isError).toBe(true);
	expect(text(r)).toBe(
		'cannon plan printed more than 4194304 bytes and was stopped\n\nstdout (tail):\n{}',
	);
});

test('cancelling the request aborts the signal given to the runner', async () => {
	let seen: AbortSignal | undefined;
	const aborted = new Promise<void>((resolve) => {
		runner.mockImplementationOnce((_args, o) => {
			seen = o?.signal;
			seen?.addEventListener('abort', () => resolve());
			return new Promise<RunResult>(() => undefined);
		});
	});
	const ac = new AbortController();
	const pending = client.callTool(planReq(), undefined, { signal: ac.signal }).catch((e) => e);
	await new Promise<void>((resolve) => {
		const t = setInterval(() => seen && (clearInterval(t), resolve()), 1);
	});
	ac.abort();
	await aborted;
	await pending;
	expect(seen?.aborted).toBe(true);
});

const SECRET = 'https://rpc.example/v3/SECRETKEY';
const traceReq = (): Req => ({
	name: 'cannon_trace',
	arguments: { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 1, rpcUrl: SECRET },
});

test('masks a secret that straddles the stderr tail cut', async () => {
	runner.mockResolvedValueOnce({
		...ok,
		exitCode: 1,
		stdout: '',
		stderr: SECRET + 'b'.repeat(7990),
	});
	const r = await client.callTool(traceReq());
	expect(JSON.stringify(r)).not.toContain('SECRETKEY');
	expect(JSON.stringify(r)).not.toContain('KEY');
});

test('masks a secret that straddles the stdout tail cut', async () => {
	runner.mockResolvedValueOnce({ ...ok, exitCode: 1, stdout: SECRET + 'b'.repeat(3990) });
	const r = await client.callTool(traceReq());
	expect(JSON.stringify(r)).not.toContain('KEY');
});

test('masks CANNON_RPC_URL for a tool that takes no rpc', async () => {
	await client.close();
	await connect({ CANNON_RPC_URL: 'http://env.example:8545/K3Y' });
	runner.mockResolvedValueOnce({ ...ok, stdout: 'at http://env.example:8545/K3Y' });
	const r = await client.callTool({ name: 'cannon_inspect', arguments: { packageRef: 'p:1' } });
	expect(text(r)).toBe('at <rpc-url>');
});

test('masks CANNON_RPC_URL when the input brings its own rpcUrl', async () => {
	await client.close();
	await connect({ CANNON_RPC_URL: 'http://env.example:8545/K3Y' });
	runner.mockResolvedValueOnce({ ...ok, stdout: 'env http://env.example:8545/K3Y own ' + RPC });
	const r = await client.callTool(planReq());
	expect(text(r)).toBe('env <rpc-url> own <rpc-url>');
});

test('a cut secret of 7 characters is kept, of 8 is masked', () => {
	expect(mask('x https:/', [SECRET])).toBe('x https:/');
	expect(mask('x https://', [SECRET])).toBe('x <rpc-url>');
});

test('a run that neither exited nor was signalled failed to start', async () => {
	runner.mockResolvedValueOnce({ ...ok, exitCode: null, stdout: '', stderr: 'spawn ENOENT' });
	const r = await client.callTool(planReq());
	expect(r.isError).toBe(true);
	expect(text(r)).toBe('cannon plan failed to start\n\nstderr (tail):\nspawn ENOENT');
});

test('a tail never starts with a lone surrogate', async () => {
	runner.mockResolvedValueOnce({ ...ok, exitCode: 1, stdout: '\u{1F600}' + 'a'.repeat(3999) });
	const r = await client.callTool(planReq());
	const t = text(r);
	expect(() => encodeURIComponent(t)).not.toThrow();
	expect(t.endsWith('\n\nstdout (tail):\n' + 'a'.repeat(3999))).toBe(true);
});

test('an empty CANNON_RPC_URL counts as unset', async () => {
	await client.close();
	await connect({ CANNON_RPC_URL: '' });
	const r = await client.callTool({ name: 'cannon_plan', arguments: { packageRef: 'p:1' } });
	expect(r.isError).toBe(true);
	expect(text(r)).toBe(
		'cannon_plan needs an RPC: pass rpcUrl or set CANNON_RPC_URL for the server',
	);
});
