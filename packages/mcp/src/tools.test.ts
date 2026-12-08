import type { z } from 'zod';
import {
	TOOLS,
	buildDryRunTool,
	decodeTool,
	inspectTool,
	planTool,
	traceTool,
	type ToolDef,
} from './tools';

const RPC = 'http://127.0.0.1:8545';
const ADDR = '0x' + '11'.repeat(20);
const ADDR2 = '0x' + '22'.repeat(20);
const parse = <S extends z.ZodObject>(t: ToolDef<S>, input: unknown) =>
	t.inputSchema.parse(input) as z.infer<S>;

test('the five tools, in order', () => {
	expect(TOOLS.map((t) => t.name)).toEqual([
		'cannon_plan',
		'cannon_inspect',
		'cannon_build_dry_run',
		'cannon_decode',
		'cannon_trace',
	]);
});

test('rpc requirement per tool', () => {
	expect(TOOLS.map((t) => t.rpc)).toEqual(['required', 'none', 'required', 'optional', 'required']);
});

test('plan: server flags first, then the input flags', () => {
	const input = parse(planTool, {
		packageRef: 'pkg:1.0.0@main',
		chainId: 31337,
		cannonfile: 'cannonfile.toml',
		block: 5,
		depth: 2,
	});
	expect(planTool.toArgs(input, RPC)).toEqual([
		'plan',
		'pkg:1.0.0@main',
		'--json',
		'--rpc-url',
		RPC,
		'--chain-id',
		'31337',
		'--cannonfile',
		'cannonfile.toml',
		'--block',
		'5',
		'--depth',
		'2',
	]);
});

test('plan: optional flags are left out, block 0 and depth 0 are kept', () => {
	expect(planTool.toArgs(parse(planTool, { packageRef: 'pkg:1.0.0@main' }), RPC)).toEqual([
		'plan',
		'pkg:1.0.0@main',
		'--json',
		'--rpc-url',
		RPC,
	]);
	expect(
		planTool.toArgs(parse(planTool, { packageRef: 'pkg:1.0.0@main', block: 0, depth: 0 }), RPC),
	).toEqual(['plan', 'pkg:1.0.0@main', '--json', '--rpc-url', RPC, '--block', '0', '--depth', '0']);
});

test('inspect: deploy-json by default, never --write-deployments', () => {
	expect(
		inspectTool.toArgs(parse(inspectTool, { packageRef: 'pkg:1.0.0@main' }), undefined),
	).toEqual(['inspect', 'pkg:1.0.0@main', '--out', 'deploy-json']);
	expect(
		inspectTool.toArgs(
			parse(inspectTool, {
				packageRef: 'pkg:1.0.0@main',
				chainId: 10,
				out: 'misc-json',
				sources: true,
			}),
			undefined,
		),
	).toEqual(['inspect', 'pkg:1.0.0@main', '--out', 'misc-json', '--chain-id', '10', '--sources']);
});

test('inspect: sources false adds no flag', () => {
	expect(
		inspectTool.toArgs(
			parse(inspectTool, { packageRef: 'pkg:1.0.0@main', sources: false }),
			undefined,
		),
	).toEqual(['inspect', 'pkg:1.0.0@main', '--out', 'deploy-json']);
});

test('build_dry_run: --dry-run and --impersonate-all are always there', () => {
	const input = parse(buildDryRunTool, {
		cannonfile: 'cannonfile.toml',
		settings: ['a=1', 'b=x y'],
		chainId: 31337,
		upgradeFrom: 'pkg:0.9.0@main',
	});
	expect(buildDryRunTool.toArgs(input, RPC)).toEqual([
		'build',
		'cannonfile.toml',
		'a=1',
		'b=x y',
		'--dry-run',
		'--impersonate-all',
		'--rpc-url',
		RPC,
		'--chain-id',
		'31337',
		'--upgrade-from',
		'pkg:0.9.0@main',
	]);
	expect(
		buildDryRunTool.toArgs(parse(buildDryRunTool, { cannonfile: 'cannonfile.toml' }), RPC),
	).toEqual(['build', 'cannonfile.toml', '--dry-run', '--impersonate-all', '--rpc-url', RPC]);
});

test('decode: --rpc-url only when there is one', () => {
	const input = parse(decodeTool, { packageRef: 'pkg:1.0.0@main', data: '0xabcd', chainId: 1 });
	expect(decodeTool.toArgs(input, undefined)).toEqual([
		'decode',
		'pkg:1.0.0@main',
		'0xabcd',
		'--json',
		'--chain-id',
		'1',
	]);
	expect(decodeTool.toArgs(input, RPC)).toEqual([
		'decode',
		'pkg:1.0.0@main',
		'0xabcd',
		'--json',
		'--chain-id',
		'1',
		'--rpc-url',
		RPC,
	]);
});

test('trace: all the optional flags', () => {
	const input = parse(traceTool, {
		packageRef: 'pkg:1.0.0@main',
		data: '0x' + 'ab'.repeat(32),
		chainId: 1,
		from: ADDR,
		to: ADDR2,
		value: '100',
		blockNumber: 7,
	});
	expect(traceTool.toArgs(input, RPC)).toEqual([
		'trace',
		'pkg:1.0.0@main',
		'0x' + 'ab'.repeat(32),
		'--json',
		'--chain-id',
		'1',
		'--rpc-url',
		RPC,
		'--from',
		ADDR,
		'--to',
		ADDR2,
		'--value',
		'100',
		'--block-number',
		'7',
	]);
});

test('trace: without the optional flags, block number 0 is kept', () => {
	const base = { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 1 };
	expect(traceTool.toArgs(parse(traceTool, base), RPC)).toEqual([
		'trace',
		'pkg:1.0.0@main',
		'0xab',
		'--json',
		'--chain-id',
		'1',
		'--rpc-url',
		RPC,
	]);
	expect(traceTool.toArgs(parse(traceTool, { ...base, blockNumber: 0 }), RPC).slice(-2)).toEqual([
		'--block-number',
		'0',
	]);
});

test.each([
	[buildDryRunTool, { cannonfile: 'cannonfile.toml', privateKey: '0x' + '22'.repeat(32) }],
	[buildDryRunTool, { cannonfile: 'cannonfile.toml', dryRun: false }],
	[buildDryRunTool, { cannonfile: 'cannonfile.toml', keepAlive: true }],
	[planTool, { packageRef: 'pkg:1.0.0@main', hints: 'plan-hints.mjs' }],
	[planTool, { packageRef: 'pkg:1.0.0@main', out: 'dir' }],
	[inspectTool, { packageRef: 'pkg:1.0.0@main', writeDeployments: 'deployments' }],
	[decodeTool, { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 1, json: false }],
	[traceTool, { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 1, privateKey: '0x22' }],
] as [ToolDef, unknown][])('rejects extra fields: %#', (tool, input) => {
	expect(tool.inputSchema.safeParse(input).success).toBe(false);
});

test.each([
	[planTool, { packageRef: '--private-key=0xabc' }],
	[planTool, { packageRef: 'pkg:1.0.0@main', cannonfile: '-w' }],
	[buildDryRunTool, { cannonfile: '--keep-alive' }],
	[buildDryRunTool, { cannonfile: 'cannonfile.toml', settings: ['--keep-alive'] }],
	[buildDryRunTool, { cannonfile: 'cannonfile.toml', upgradeFrom: '-x' }],
	[decodeTool, { packageRef: 'pkg:1.0.0@main', data: '--json', chainId: 1 }],
	[traceTool, { packageRef: '-v', data: '0xab', chainId: 1 }],
	[inspectTool, { packageRef: '-v' }],
	[planTool, { packageRef: '' }],
] as [ToolDef, unknown][])('rejects a leading dash in every free string: %#', (tool, input) => {
	expect(tool.inputSchema.safeParse(input).success).toBe(false);
});

test.each([
	['file:///etc/passwd', false],
	['javascript:alert(1)', false],
	['-x', false],
	['127.0.0.1:8545', false],
	['http://127.0.0.1:8545', true],
	['https://rpc.example.org/v3/key', true],
	['ws://127.0.0.1:8546', true],
	['wss://rpc.example.org/ws', true],
])('rejects rpc urls that are not http(s) or ws(s): %s', (rpcUrl, ok) => {
	const input = { packageRef: 'pkg:1.0.0@main', rpcUrl };
	expect(planTool.inputSchema.safeParse(input).success).toBe(ok);
});

test.each([
	['a', false],
	['=1', false],
	['1a=2', false],
	['a-b=1', false],
	['a=', true],
	['a_b=x=y', true],
])('rejects settings that are not name=value: %s', (setting, ok) => {
	const input = { cannonfile: 'cannonfile.toml', settings: [setting] };
	expect(buildDryRunTool.inputSchema.safeParse(input).success).toBe(ok);
});

test.each([
	[decodeTool, { packageRef: 'pkg:1.0.0@main', data: '0xab' }],
	[decodeTool, { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 0 }],
	[decodeTool, { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 1.5 }],
	[traceTool, { packageRef: 'pkg:1.0.0@main', data: '0xab' }],
	[traceTool, { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 0 }],
	[traceTool, { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 1.5 }],
] as [ToolDef, unknown][])('requires chainId for decode and trace: %#', (tool, input) => {
	expect(tool.inputSchema.safeParse(input).success).toBe(false);
});

test.each([['0xabc'], ['xyz'], ['']])('rejects data that is not even-length hex: %j', (data) => {
	for (const tool of [decodeTool, traceTool]) {
		expect(
			tool.inputSchema.safeParse({ packageRef: 'pkg:1.0.0@main', data, chainId: 1 }).success,
		).toBe(false);
	}
});

test('accepts data with and without 0x', () => {
	for (const data of ['0xabcd', 'abcd', '0xABCD']) {
		expect(
			decodeTool.inputSchema.safeParse({ packageRef: 'pkg:1.0.0@main', data, chainId: 1 }).success,
		).toBe(true);
	}
});

test('rejects bad addresses, values and numbers', () => {
	const base = { packageRef: 'pkg:1.0.0@main', data: '0xab', chainId: 1 };
	for (const extra of [
		{ from: '0x1234' },
		{ to: ADDR + '00' },
		{ from: ADDR + '0' },
		{ value: '-1' },
		{ value: '1.5' },
		{ blockNumber: -1 },
		{ blockNumber: 1.5 },
	]) {
		expect(traceTool.inputSchema.safeParse({ ...base, ...extra }).success).toBe(false);
	}
	expect(planTool.inputSchema.safeParse({ packageRef: 'p:1@m', block: -1 }).success).toBe(false);
	expect(planTool.inputSchema.safeParse({ packageRef: 'p:1@m', depth: 1.5 }).success).toBe(false);
	expect(inspectTool.inputSchema.safeParse({ packageRef: 'p:1@m', out: 'text' }).success).toBe(
		false,
	);
});
