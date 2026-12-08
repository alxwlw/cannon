import * as viem from 'viem';
import { approvedSignature } from '../__fixtures__/safe';
import { ChainReader } from '../read';
import { buildReport } from '../report';
import { exitCodeOf } from '../rows';
import { planSafe } from './index';
import { SafeInfo, probeSafe } from './probe';
import { safeTxHashes } from './hash';
import { TimelockInfo, castExecuteLine, operationId, operationOf, probeTimelock } from './timelock';
import type { Capture } from './capture';
import type { CapturedTx, SafeBatchStage, SafeReport, TimelockStage, TimelockState } from './types';

const CHAIN_ID = 13370;
const addr = (n: number): viem.Address => viem.getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const S = addr(0xa01);
const S2 = addr(0xa02);
const TL = addr(0x71c0);
const E = addr(0xe01);
const OWNER = addr(0xf01);
const T1 = addr(0xc01);
const T2 = addr(0xc02);
const PROPOSER = `0x${'a1'.repeat(32)}` as viem.Hex;
const EXECUTOR = `0x${'e2'.repeat(32)}` as viem.Hex;
const SAFE_NONCE = 7n;
const BLOCK_TIME = 1_000_000n;
const MIN_DELAY = 3600n;

interface World {
	state: TimelockState;
	/** getTimestamp(id) */
	timestamp: bigint;
	proposers: viem.Address[];
	executors: viem.Address[];
	openExecutor: boolean;
	/** hashOperationBatch answers this instead of the real hash */
	idOverride?: viem.Hex;
	/** checkNSignatures reverts */
	refuse: boolean;
}

const world = (over: Partial<World> = {}): World => ({
	state: 'unscheduled',
	timestamp: 0n,
	proposers: [S],
	executors: [S],
	openExecutor: false,
	refuse: false,
	...over,
});

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isSafe = (a: string) => same(a, S) || same(a, S2);

/** A reader that answers for Safes S and S2 and for the timelock TL, by function name. */
function fakeChain(w: World): ChainReader {
	const revert = () => Object.assign(new Error('reverted'), { shortMessage: 'reverted' });
	return {
		blockNumber: 10n,
		async getBlockTimestamp() {
			return BLOCK_TIME;
		},
		async getTransaction() {
			throw new Error('transaction not found');
		},
		async getCode(address) {
			return isSafe(address) || same(address, TL) ? '0x00' : undefined;
		},
		async call(address, fn, args) {
			if (isSafe(address)) {
				switch (fn.name) {
					case 'VERSION':
						return '1.4.1';
					case 'getThreshold':
						return 1n;
					case 'getOwners':
						return [OWNER];
					case 'nonce':
						return SAFE_NONCE;
					case 'domainSeparator':
						return safeTxHashes({
							chainId: CHAIN_ID,
							safe: address,
							tx: { ...zeroTx },
						}).domainHash;
					case 'getTransactionHash': {
						const [
							to,
							value,
							data,
							operation,
							safeTxGas,
							baseGas,
							gasPrice,
							gasToken,
							refund,
							nonce,
						] = args as [
							viem.Address,
							bigint,
							viem.Hex,
							0 | 1,
							bigint,
							bigint,
							bigint,
							viem.Address,
							viem.Address,
							bigint,
						];
						return safeTxHashes({
							chainId: CHAIN_ID,
							safe: address,
							tx: {
								to,
								value,
								data,
								operation,
								safeTxGas,
								baseGas,
								gasPrice,
								gasToken,
								refundReceiver: refund,
								nonce,
							},
						}).safeTxHash;
					}
					case 'encodeTransactionData':
						return '0x';
					case 'approvedHashes':
						return 0n;
					case 'checkNSignatures':
						if (w.refuse) throw Object.assign(new Error('GS026'), { shortMessage: 'GS026' });
						return undefined;
				}
				throw revert();
			}
			if (same(address, TL)) {
				switch (fn.name) {
					case 'getMinDelay':
						return MIN_DELAY;
					case 'PROPOSER_ROLE':
						return PROPOSER;
					case 'EXECUTOR_ROLE':
						return EXECUTOR;
					case 'hasRole': {
						const [role, who] = args as [viem.Hex, viem.Address];
						if (role === PROPOSER) return w.proposers.some((p) => same(p, who));
						if (same(who, viem.zeroAddress)) return w.openExecutor;
						return w.executors.some((p) => same(p, who));
					}
					case 'hashOperationBatch': {
						const [targets, values, payloads, predecessor, salt] = args as [
							viem.Address[],
							bigint[],
							viem.Hex[],
							viem.Hex,
							viem.Hex,
						];
						return w.idOverride ?? operationId({ targets, values, payloads, predecessor, salt });
					}
					case 'isOperationDone':
						return w.state === 'done';
					case 'isOperationReady':
						return w.state === 'ready';
					case 'isOperationPending':
						return w.state === 'pending';
					case 'getTimestamp':
						return w.timestamp;
				}
			}
			throw revert();
		},
	};
}

const zeroTx = {
	to: viem.zeroAddress,
	value: 0n,
	data: '0x' as viem.Hex,
	operation: 0 as const,
	safeTxGas: 0n,
	baseGas: 0n,
	gasPrice: 0n,
	gasToken: viem.zeroAddress,
	refundReceiver: viem.zeroAddress,
	nonce: 0n,
};

const tx = (
	from: viem.Address,
	step: string,
	to: viem.Address | null = T1,
	data: viem.Hex = '0x',
): CapturedTx => ({ step, from, to, value: 0n, data });

const capture = (txs: CapturedTx[], over: Partial<Capture> = {}): Capture => ({
	txs,
	failed: new Map(),
	unattributed: [],
	state: {},
	...over,
});

async function run(
	w: World,
	txs: CapturedTx[],
	extra: Partial<Parameters<typeof planSafe>[0]> = {},
	cap: Partial<Capture> = {},
): Promise<SafeReport> {
	const reader = fakeChain(w);
	const safe = (await probeSafe(reader, S)) as SafeInfo;
	return planSafe({
		reader,
		chainId: CHAIN_ID,
		capture: capture(txs, cap),
		safe,
		recordState: {},
		partialRecord: false,
		...extra,
	});
}

const exitOf = (safe: SafeReport) =>
	exitCodeOf(
		buildReport({ pkg: 'p:1@main', chainId: CHAIN_ID, block: 10n, steps: [], pending: [], safe }),
	);
const timelocks = (r: SafeReport) =>
	r.stages.filter((s) => s.kind === 'timelock') as TimelockStage[];
const nonceOf = (b: SafeBatchStage | TimelockStage['execute'] | null) =>
	(b as SafeBatchStage).nonce;

describe('planSafe with a timelock stage', () => {
	let savedExitCode: typeof process.exitCode;
	beforeEach(() => {
		savedExitCode = process.exitCode;
	});
	afterEach(() => {
		process.exitCode = savedExitCode;
	});

	it('a run of timelock transactions is one operation, closed by a transaction of another signer', async () => {
		const report = await run(world(), [
			tx(TL, 'invoke.a'),
			tx(TL, 'invoke.a', T2),
			tx(E, 'invoke.b'),
			tx(TL, 'invoke.c'),
		]);

		expect(report.errors).toEqual([]);
		expect(report.stages.map((s) => s.kind)).toEqual(['timelock', 'signer', 'timelock']);
		const [first, second] = timelocks(report);
		expect(first.calls.map((c) => c.to)).toEqual([T1, T2]);
		expect(second.calls.map((c) => c.to)).toEqual([T1]);
		expect(first.timelock).toBe(TL);
		expect(first.minDelay).toBe('3600');
	});

	it('an unscheduled operation has a schedule batch with nonce N and an execute batch with N+1, and the next Safe batch takes N+2', async () => {
		const report = await run(world(), [
			tx(TL, 'invoke.a'),
			tx(TL, 'invoke.a', T2),
			tx(S, 'invoke.b'),
		]);

		expect(report.errors).toEqual([]);
		const [t] = timelocks(report);
		expect(t.state).toBe('unscheduled');
		expect(t.readyAt).toBe('1003600');
		expect(t.schedule?.nonce).toBe('7');
		expect(t.schedule?.safe).toBe(S);
		expect(t.schedule?.calls).toHaveLength(1);
		expect(t.schedule?.calls[0]).toMatchObject({
			to: TL,
			func: 'scheduleBatch',
			contract: 'TimelockController',
		});
		expect(t.schedule?.calls[0].args?.at(-1)).toBe('3600');
		expect(t.schedule?.calls[0]).not.toHaveProperty('logs');
		expect(t.execute).toMatchObject({ kind: 'batch', nonce: '8' });
		expect((t.execute as SafeBatchStage).calls[0].func).toBe('executeBatch');
		const last = report.stages[1] as SafeBatchStage;
		expect(last.kind).toBe('batch');
		expect(last.nonce).toBe('9');
	});

	it('a pending operation has only the execute batch, ready at getTimestamp(id)', async () => {
		const report = await run(world({ state: 'pending', timestamp: 1_234_567n }), [
			tx(TL, 'invoke.a'),
		]);

		const [t] = timelocks(report);
		expect(t.schedule).toBeNull();
		expect(nonceOf(t.execute)).toBe('7');
		expect(t.readyAt).toBe('1234567');
	});

	it('a ready operation has only the execute batch', async () => {
		const report = await run(world({ state: 'ready', timestamp: 999_000n }), [tx(TL, 'invoke.a')]);

		const [t] = timelocks(report);
		expect(t.state).toBe('ready');
		expect(t.schedule).toBeNull();
		expect(t.execute?.kind).toBe('batch');
		expect(t.readyAt).toBe('999000');
	});

	it("a done operation has no batch, and the next Safe batch takes the Safe's own nonce", async () => {
		const report = await run(world({ state: 'done', timestamp: 1n }), [
			tx(TL, 'invoke.a'),
			tx(S, 'invoke.b'),
		]);

		const [t] = timelocks(report);
		expect(t.schedule).toBeNull();
		expect(t.execute).toBeNull();
		expect(t.readyAt).toBeNull();
		expect((report.stages[1] as SafeBatchStage).nonce).toBe('7');
	});

	it('an open EXECUTOR_ROLE gives a cast send line instead of an execute batch', async () => {
		const calls = [tx(TL, 'invoke.a'), tx(S, 'invoke.b')];
		const report = await run(world({ openExecutor: true, executors: [] }), calls);

		const [t] = timelocks(report);
		const op = operationOf([calls[0]], t.salt as viem.Hex);
		expect(t.execute).toEqual({ kind: 'send', command: castExecuteLine(TL, op) });
		// the schedule took N, the send spends none: the next Safe batch takes N+1
		expect(t.schedule?.nonce).toBe('7');
		expect((report.stages[1] as SafeBatchStage).nonce).toBe('8');
	});

	it('a Safe found by from executes when the --safe Safe lacks EXECUTOR_ROLE', async () => {
		const report = await run(world({ executors: [S2] }), [tx(TL, 'invoke.a'), tx(S2, 'invoke.b')]);

		expect(report.errors).toEqual([]);
		const [t] = timelocks(report);
		expect(t.schedule?.safe).toBe(S);
		const exec = t.execute as SafeBatchStage;
		expect(exec.safe).toBe(S2);
		expect(exec.nonce).toBe('7');
		expect((report.stages[1] as SafeBatchStage).nonce).toBe('8');
	});

	it('the first Safe with EXECUTOR_ROLE executes: the --safe Safe comes before a Safe found by from', async () => {
		const report = await run(world({ executors: [S, S2] }), [
			tx(TL, 'invoke.a'),
			tx(S2, 'invoke.b'),
		]);

		expect(report.errors).toEqual([]);
		expect((timelocks(report)[0].execute as SafeBatchStage).safe).toBe(S);
	});

	it('a done operation needs no executor', async () => {
		const report = await run(world({ state: 'done', executors: [] }), [tx(TL, 'invoke.a')]);

		expect(report.errors).toEqual([]);
		expect(timelocks(report)[0].execute).toBeNull();
		expect(exitOf(report)).toBe(0);
	});

	it('--safe without PROPOSER_ROLE is an error', async () => {
		const report = await run(world({ proposers: [] }), [tx(TL, 'invoke.a')]);

		expect(report.stages).toEqual([]);
		expect(report.errors).toEqual([
			{
				step: 'invoke.a',
				detail: `Safe ${S} has no PROPOSER_ROLE on timelock ${TL}: it cannot schedule the operation`,
			},
		]);
		expect(exitOf(report)).toBe(1);
	});

	it('nobody to execute is an error', async () => {
		const report = await run(world({ executors: [] }), [tx(TL, 'invoke.a')]);

		expect(report.stages).toEqual([]);
		expect(report.errors).toHaveLength(1);
		expect(report.errors[0].detail).toMatch(
			new RegExp(`^nobody can execute operation 0x[0-9a-f]{64} of timelock ${TL}: EXECUTOR_ROLE`),
		);
		expect(exitOf(report)).toBe(1);
	});

	it('an id that differs from hashOperationBatch is an error and drops the operation', async () => {
		const other = `0x${'ab'.repeat(32)}` as viem.Hex;
		const report = await run(world({ idOverride: other }), [tx(TL, 'invoke.a'), tx(S, 'invoke.b')]);

		expect(report.errors).toHaveLength(1);
		expect(report.errors[0].detail).toMatch(
			new RegExp(
				`^operation id 0x[0-9a-f]{64} differs from hashOperationBatch ${other} of timelock`,
			),
		);
		expect(timelocks(report)).toEqual([]);
		expect(exitOf(report)).toBe(1);
	});

	it('a contract creation by the timelock is an error', async () => {
		const report = await run(world(), [tx(TL, 'deploy.x', null, '0x6000')]);

		expect(report.errors).toEqual([
			{ step: 'deploy.x', detail: 'a timelock operation cannot deploy without create2' },
		]);
		expect(report.stages).toEqual([]);
		expect(exitOf(report)).toBe(1);
	});

	it('a timelock step that reverted on the fork is an error', async () => {
		const report = await run(
			world(),
			[tx(TL, 'invoke.a')],
			{},
			{
				failed: new Map([['invoke.a', 'execution reverted']]),
			},
		);

		expect(report.errors).toEqual([{ step: 'invoke.a', detail: 'execution reverted' }]);
		expect(report.stages).toEqual([]);
		expect(exitOf(report)).toBe(1);
	});

	it('--timelock-salt replaces the derived salt', async () => {
		const salt = `0x${'5a'.repeat(32)}` as viem.Hex;
		const calls = [tx(TL, 'invoke.a')];
		const [derived] = timelocks(await run(world(), calls));
		const [forced] = timelocks(await run(world(), calls, { timelockSalt: salt }));

		expect(forced.salt).toBe(salt);
		expect(derived.salt).not.toBe(salt);
		expect(forced.id).toBe(operationId(operationOf(calls, salt)));
		expect(forced.id).not.toBe(derived.id);
	});

	it('--timelock-salt over two operations is an error, and neither gets the salt', async () => {
		const salt = `0x${'5a'.repeat(32)}` as viem.Hex;
		// a call of another signer closes the first operation: two operations on the same timelock
		const calls = [tx(TL, 'invoke.a'), tx(E, 'invoke.b'), tx(TL, 'invoke.c')];
		const report = await run(world(), calls, { timelockSalt: salt });

		expect(report.errors).toEqual([
			{ detail: '--timelock-salt applies to one timelock operation; the plan has 2' },
		]);
		expect(timelocks(report)).toHaveLength(2);
		expect(timelocks(report).map((o) => o.salt)).not.toContain(salt);
		expect(exitOf(report)).toBe(1);
	});

	it('--timelock-salt over one operation is no error; over none it is ignored', async () => {
		const salt = `0x${'5a'.repeat(32)}` as viem.Hex;
		const one = await run(world(), [tx(TL, 'invoke.a'), tx(E, 'invoke.b')], { timelockSalt: salt });
		expect(one.errors).toEqual([]);
		expect(timelocks(one).map((o) => o.salt)).toEqual([salt]);
		const none = await run(world(), [tx(E, 'invoke.b')], { timelockSalt: salt });
		expect(none.errors).toEqual([]);
		expect(timelocks(none)).toEqual([]);
	});

	it('the salt comes from the record as read: two runs over the same record give the same id', async () => {
		const recordState = {
			'invoke.a': {
				version: 1,
				hash: null,
				artifacts: {
					txns: { first: { hash: `0x${'01'.repeat(32)}`, events: {}, deployedOn: 'x' } },
				},
			},
		} as unknown as NonNullable<Parameters<typeof planSafe>[0]['recordState']>;
		const calls = () => [tx(TL, 'invoke.a')];
		const [one] = timelocks(await run(world(), calls(), { recordState }));
		const [two] = timelocks(await run(world(), calls(), { recordState }));
		const [bare] = timelocks(await run(world(), calls()));

		expect(two.id).toBe(one.id);
		expect(two.salt).toBe(one.salt);
		expect(bare.id).not.toBe(one.id);
	});

	it('two operations split by a Safe batch get distinct ids and nonces in stage order', async () => {
		const report = await run(world(), [
			tx(TL, 'invoke.a'),
			tx(S, 'invoke.b'),
			tx(TL, 'invoke.c', T2),
		]);

		expect(report.errors).toEqual([]);
		expect(report.stages.map((s) => s.kind)).toEqual(['timelock', 'batch', 'timelock']);
		const [one, two] = timelocks(report);
		expect([one.schedule?.nonce, nonceOf(one.execute)]).toEqual(['7', '8']);
		expect((report.stages[1] as SafeBatchStage).nonce).toBe('9');
		expect([two.schedule?.nonce, nonceOf(two.execute)]).toEqual(['10', '11']);
		expect(two.salt).not.toBe(one.salt);
		expect(two.id).not.toBe(one.id);
	});

	it('the probed --timelock is used as given, not probed again', async () => {
		const reader = fakeChain(world());
		const probed = (await probeTimelock(reader, TL)) as TimelockInfo;
		const report = await run(world(), [tx(TL, 'invoke.a')], {
			timelock: { ...probed, openExecutor: true },
		});

		expect(timelocks(report)[0].execute?.kind).toBe('send');
	});

	it('a signature under the schedule batch is checked, not unknown', async () => {
		const calls = [tx(TL, 'invoke.a')];
		const [bare] = timelocks(await run(world(), calls));
		const hash = (bare.schedule as SafeBatchStage).safeTxHash.toLowerCase();
		const blob = approvedSignature(OWNER);
		const report = await run(world(), calls, { signatures: new Map([[hash, blob]]) });

		const [t] = timelocks(report);
		expect(report.unknownSignatures).toEqual([]);
		expect(t.schedule?.signatures).toMatchObject([
			{ signer: OWNER, kind: 'approved', owner: true, accepted: true },
		]);
		expect(t.schedule?.confirmations).toBe(1);
	});

	it('a refused signature under the execute batch makes exit 2', async () => {
		const calls = [tx(TL, 'invoke.a')];
		const [bare] = timelocks(await run(world(), calls));
		const hash = (bare.execute as SafeBatchStage).safeTxHash.toLowerCase();
		const blob = approvedSignature(OWNER);

		const ok = await run(world(), calls, { signatures: new Map([[hash, blob]]) });
		expect(exitOf(ok)).toBe(0);
		const refused = await run(world({ refuse: true }), calls, {
			signatures: new Map([[hash, blob]]),
		});
		const [t] = timelocks(refused);
		expect((t.execute as SafeBatchStage).signatures).toMatchObject([
			{ signer: OWNER, accepted: false, error: 'GS026' },
		]);
		expect(refused.errors).toEqual([]);
		expect(exitOf(refused)).toBe(2);
	});
});
