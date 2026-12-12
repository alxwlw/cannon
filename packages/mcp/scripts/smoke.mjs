// Smoke of the five tools of the MCP server over stdio, on the example `examples/plan-gate` built on a local anvil.
// Run it from `examples/plan-gate` with the environment of the job `anvil` of `.github/workflows/plan-gate.yml`
// and `CANNON_RPC_URL` set: `node ../../packages/mcp/scripts/smoke.mjs`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const REF = 'examples-plan-gate:0.0.1@main';
const CHAIN_ID = 31337;
const TOOL_NAMES = [
	'cannon_plan',
	'cannon_inspect',
	'cannon_build_dry_run',
	'cannon_decode',
	'cannon_trace',
];
const CALL = { timeout: 300_000 };
const bin = resolve(dirname(fileURLToPath(import.meta.url)), '../bin/cannon-mcp.js');

const texts = (result) =>
	(result.content ?? []).filter((b) => b.type === 'text').map((b) => b.text);
const text = (result) => texts(result).join('\n');
const lastText = (result) => texts(result).at(-1) ?? '';

// the first value of `key` found in a walk of `node`
const findField = (node, key) => {
	if (node === null || typeof node !== 'object') return undefined;
	if (typeof node[key] === 'string') return node[key];
	for (const value of Object.values(node)) {
		const found = findField(value, key);
		if (found !== undefined) return found;
	}
	return undefined;
};

// the address of the first object found under the key `name`
const findAddress = (node, name) => {
	if (node === null || typeof node !== 'object') return undefined;
	const own = node[name];
	if (typeof own?.address === 'string') return own.address;
	for (const value of Object.values(node)) {
		const found = findAddress(value, name);
		if (found !== undefined) return found;
	}
	return undefined;
};

// file names and sha256 of the content of a directory, one level deep
const snapshot = (dir) =>
	readdirSync(dir)
		.sort()
		.map((name) => {
			const path = join(dir, name);
			const hash = statSync(path).isFile()
				? createHash('sha256').update(readFileSync(path)).digest('hex')
				: 'dir';
			return `${name} ${hash}`;
		});

// a tool call that must fail, as an isError answer or as a thrown error: the text of either
const failure = async (client, params) => {
	try {
		const result = await client.callTool(params, undefined, CALL);
		assert.equal(result.isError, true, `${params.name} did not fail: ${text(result)}`);
		return text(result);
	} catch (err) {
		if (err instanceof assert.AssertionError) throw err;
		return String(err?.message ?? err);
	}
};

const client = new Client({ name: 'cannon-mcp-smoke', version: '0.0.0' });
const transport = new StdioClientTransport({
	command: process.execPath,
	args: [bin],
	cwd: process.cwd(),
	env: process.env,
	stderr: 'inherit',
});

const checks = [
	[
		'tools in order',
		async () => {
			const { tools } = await client.listTools();
			assert.deepEqual(
				tools.map((t) => t.name),
				TOOL_NAMES,
			);
		},
	],
	[
		'cannon_plan',
		async () => {
			const result = await client.callTool(
				{
					name: 'cannon_plan',
					arguments: { packageRef: REF, chainId: CHAIN_ID, cannonfile: 'cannonfile.toml' },
				},
				undefined,
				CALL,
			);
			assert.notEqual(result.isError, true, text(result));
			assert.equal(JSON.parse(lastText(result)).version, 1);
		},
	],
	[
		'cannon_inspect',
		async () => {
			const result = await client.callTool(
				{ name: 'cannon_inspect', arguments: { packageRef: REF, chainId: CHAIN_ID } },
				undefined,
				CALL,
			);
			assert.notEqual(result.isError, true, text(result));
			const state = JSON.parse(text(result)).state;
			assert.equal(typeof state, 'object');
			assert.notEqual(state, null);
			const hash = findField(state, 'deployTxnHash');
			assert.match(hash ?? '', /^0x[0-9a-fA-F]{64}$/, 'no deployTxnHash in the state');
			const proxy = findAddress(state, 'Proxy');
			assert.match(proxy ?? '', /^0x[0-9a-fA-F]{40}$/, 'no Proxy address in the state');
			shared.hash = hash;
			shared.proxy = proxy;
		},
	],
	[
		'cannon_decode',
		async () => {
			const data = execFileSync('cast', ['calldata', 'setCount(uint256)', '3'], {
				encoding: 'utf8',
			}).trim();
			const result = await client.callTool(
				{ name: 'cannon_decode', arguments: { packageRef: REF, chainId: CHAIN_ID, data } },
				undefined,
				CALL,
			);
			assert.notEqual(result.isError, true, text(result));
			assert.match(text(result), /setCount/);
		},
	],
	[
		'cannon_trace by transaction hash',
		async () => {
			const rpc = process.env.CANNON_RPC_URL;
			assert.ok(rpc, 'CANNON_RPC_URL is not set');
			const result = await client.callTool(
				{
					name: 'cannon_trace',
					arguments: { packageRef: REF, chainId: CHAIN_ID, data: shared.hash },
				},
				undefined,
				CALL,
			);
			assert.notEqual(result.isError, true, text(result));
			assert.notEqual(text(result).trim(), '');
			assert.match(text(result), /Detected transaction hash/);
			assert.ok(!text(result).includes(rpc), 'the RPC URL is not masked');
		},
	],
	[
		'cannon_trace by calldata',
		async () => {
			const rpc = process.env.CANNON_RPC_URL;
			assert.ok(rpc, 'CANNON_RPC_URL is not set');
			// traced by calldata, sent to the Proxy of the package: the only step that checks `to`
			const data = execFileSync('cast', ['calldata', 'setCount(uint256)', '3'], {
				encoding: 'utf8',
			}).trim();
			const result = await client.callTool(
				{
					name: 'cannon_trace',
					arguments: { packageRef: REF, chainId: CHAIN_ID, data, to: shared.proxy },
				},
				undefined,
				CALL,
			);
			assert.notEqual(result.isError, true, text(result));
			assert.notEqual(text(result).trim(), '');
			assert.ok(!text(result).includes(rpc), 'the RPC URL is not masked');
		},
	],
	[
		'cannon_build_dry_run leaves the store alone',
		async () => {
			const tags = join(process.env.CANNON_DIRECTORY ?? '', 'tags');
			const before = snapshot(tags);
			const result = await client.callTool(
				{
					name: 'cannon_build_dry_run',
					arguments: { cannonfile: 'cannonfile.pending.toml', chainId: CHAIN_ID },
				},
				undefined,
				CALL,
			);
			assert.notEqual(result.isError, true, text(result));
			assert.match(text(result), /would have been successfully built/);
			assert.deepEqual(snapshot(tags), before);
		},
	],
	[
		'cannon_publish is not a tool',
		async () => {
			const outcome = await failure(client, { name: 'cannon_publish', arguments: {} });
			assert.match(outcome, /cannon_publish.*not found|not found.*cannon_publish/i);
		},
	],
	[
		'a private key is rejected',
		async () => {
			const outcome = await failure(client, {
				name: 'cannon_build_dry_run',
				arguments: { cannonfile: 'cannonfile.toml', privateKey: `0x${'22'.repeat(32)}` },
			});
			// the strict schema names the rejected field, so an unrelated failure of the build does not pass
			assert.match(outcome, /Unrecognized key: "privateKey"/);
		},
	],
];

const shared = {};
let failed = false;
try {
	await client.connect(transport);
	for (const [i, [name, run]] of checks.entries()) {
		try {
			await run();
			console.log(`ok ${i + 1} ${name}`);
		} catch (err) {
			failed = true;
			console.error(`not ok ${i + 1} ${name}: ${err?.stack ?? err}`);
			break;
		}
	}
} catch (err) {
	failed = true;
	console.error(`smoke: the server did not start: ${err?.stack ?? err}`);
} finally {
	await client.close().catch(() => {});
}
process.exitCode = failed ? 1 : 0;
