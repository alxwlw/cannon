import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import { RawChainDefinition } from '@usecannon/builder';
import fixture from './__fixtures__/PlanFixture.json';
import { spawnAnvil } from './__fixtures__/anvil';
import {
	buildFixtureRecord,
	FIXTURE_ACCOUNT,
	fixtureClients,
	fixtureSources,
	fixtureStorage,
} from './__fixtures__/record';
import { SAFE_OWNERS, deploySafe, execBatch, installSafe141 } from './__fixtures__/safe';
import { deployTimelock } from './__fixtures__/timelock';
import { plan, PlanOptions } from './index';
import { toMarkdown } from './report';
import { exitCodeOf } from './rows';
import { TIMELOCK_ABI } from './safe/abi';
import type { SafeBatchStage, TimelockStage } from './safe/types';

const CHAIN_ID = 13370;
const NAME = 'plan-timelock-acceptance';
const MIN_DELAY = 3600n;
const OWNERS = SAFE_OWNERS.slice(0, 3);
const abi = fixture.abi as viem.Abi;

// The tests run in order and share the chain: 1-2 plan the operation, 3 executes its schedule batch, 4 moves the clock,
// 5 executes the operation. 6-10 each have a timelock of their own (or none) and read nothing the earlier ones left,
// except that they run after 5 and so see a Safe with a higher nonce.
describe('cannon plan --safe --timelock on a Safe 1.4.1 2-of-3 and a TimelockController, end to end', () => {
	let tmp: string;
	let live: { url: string; stop(): Promise<void> };
	let safe: viem.Address;
	let timelock: viem.Address;
	let fixtureAddress: viem.Address;
	let cannonfile: string;
	let sources: () => Promise<Awaited<ReturnType<typeof fixtureSources>>>;

	const options = (over: Partial<PlanOptions> = {}): PlanOptions => ({
		packageRef: `${NAME}:1.0.0`,
		bytecode: true,
		cannonfile,
		safe,
		timelock,
		...over,
	});
	// a fresh `sources` for each run: the fork and the chain reader are per run
	const run = async (over: Partial<PlanOptions> = {}) => plan(options(over), await sources());
	const stageOf = (r: Awaited<ReturnType<typeof plan>>): TimelockStage => {
		const stages = r.safe!.stages;
		expect(stages.map((s) => s.kind)).toEqual(['timelock']);
		return stages[0] as TimelockStage;
	};
	const clients = () => fixtureClients(live.url, CHAIN_ID);
	const read = (
		address: viem.Address,
		abiOf: viem.Abi,
		functionName: string,
		args: unknown[] = [],
	) => clients().pub.readContract({ address, abi: abiOf, functionName, args } as never);
	const safeNonce = () =>
		read(
			safe,
			viem.parseAbi(['function nonce() view returns (uint256)']),
			'nonce',
		) as Promise<bigint>;
	const hashOf = (t: viem.Address, op: TimelockStage) =>
		read(t, TIMELOCK_ABI, 'hashOperationBatch', [
			op.calls.map((c) => c.to),
			op.calls.map((c) => BigInt(c.value)),
			op.calls.map((c) => c.data),
			op.predecessor,
			op.salt,
		]) as Promise<viem.Hex>;

	beforeAll(async () => {
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-plan-timelock-'));
		live = await spawnAnvil({ chainId: CHAIN_ID });
		await installSafe141(live.url);
		safe = await deploySafe(live.url, {
			owners: OWNERS.map((o) => o.address),
			threshold: 2,
			saltNonce: 71n,
		});
		timelock = await deployTimelock(live.url, {
			minDelay: MIN_DELAY,
			proposers: [safe],
			executors: [safe],
		});

		const raw: RawChainDefinition = {
			name: NAME,
			version: '1.0.0',
			deploy: { fixture: { artifact: 'PlanFixture', args: [safe], create2: true } },
		};
		const storage = fixtureStorage();
		const built = await buildFixtureRecord(live.url, raw, storage);
		fixtureAddress = built.addresses.fixture;
		sources = () => fixtureSources(live.url, storage);

		cannonfile = path.join(tmp, 'cannonfile.toml');
		await fs.writeFile(
			cannonfile,
			[
				`name = "${NAME}"`,
				'version = "1.0.0"',
				'[deploy.fixture]',
				'artifact = "PlanFixture"',
				`args = ["${safe}"]`,
				'create2 = true',
				'[invoke.setValue]',
				'target = ["fixture"]',
				'func = "setValue"',
				'args = ["42"]',
				'[invoke.setLimit]',
				'target = ["fixture"]',
				'func = "setLimit"',
				'args = ["7", "5"]',
				'depends = ["invoke.setValue"]',
				'',
			].join('\n'),
		);
	}, 180_000);

	afterAll(async () => {
		try {
			await live?.stop();
		} finally {
			if (tmp) await fs.rm(tmp, { recursive: true, force: true });
		}
	}, 60_000);

	afterEach(() => {
		jest.restoreAllMocks();
	});

	let operationId: viem.Hex;

	it('before schedule: one unscheduled operation with a schedule batch and an execute batch, its id is hashOperationBatch of the timelock', async () => {
		const report = await run();
		expect(report.safe?.errors).toEqual([]);
		const op = stageOf(report);
		expect(op.timelock).toBe(timelock);
		expect(op.minDelay).toBe('3600');
		expect(op.calls.map((c) => [c.step, c.func, c.to])).toEqual([
			['invoke.setValue', 'setValue', fixtureAddress],
			['invoke.setLimit', 'setLimit', fixtureAddress],
		]);
		expect(op.state).toBe('unscheduled');
		const nonce = await safeNonce();
		const schedule = op.schedule as SafeBatchStage;
		const execute = op.execute as SafeBatchStage;
		expect(schedule.nonce).toBe(nonce.toString());
		expect(execute.kind).toBe('batch');
		expect(execute.nonce).toBe((nonce + 1n).toString());
		expect(op.id).toBe(await hashOf(timelock, op));
		// the block B the run pinned: the time of the last block plus the minimum delay
		const pinned = await clients().pub.getBlock({ blockNumber: BigInt(report.block) });
		expect(op.readyAt).toBe((pinned.timestamp + MIN_DELAY).toString());
		expect(exitCodeOf(report)).toBe(2);
		const md = toMarkdown(report);
		expect(md).toContain('#### Schedule');
		expect(md).toContain('#### Execute');
		operationId = op.id as viem.Hex;
	}, 180_000);

	it('the operation id is the same in a second run over the same record', async () => {
		const op = stageOf(await run());
		expect(op.id).toBe(operationId);
	}, 180_000);

	it('after the schedule batch executes: pending, ready at getTimestamp(id)', async () => {
		const before = stageOf(await run());
		const receipt = await execBatch(
			live.url,
			CHAIN_ID,
			safe,
			before.schedule as SafeBatchStage,
			OWNERS.slice(0, 2),
		);
		expect(receipt.status).toBe('success');
		const op = stageOf(await run());
		expect(op.id).toBe(operationId);
		expect(op.state).toBe('pending');
		expect(op.schedule).toBeNull();
		expect((op.execute as SafeBatchStage).nonce).toBe((await safeNonce()).toString());
		const timestamp = (await read(timelock, TIMELOCK_ABI, 'getTimestamp', [operationId])) as bigint;
		expect(op.readyAt).toBe(timestamp.toString());
	}, 180_000);

	it('after evm_increaseTime past the delay: ready', async () => {
		const { pub } = clients();
		await pub.request({ method: 'evm_increaseTime', params: [Number(MIN_DELAY)] } as never);
		await pub.request({ method: 'evm_mine', params: [] } as never);
		const op = stageOf(await run());
		expect(op.id).toBe(operationId);
		expect(op.state).toBe('ready');
	}, 180_000);

	it('after the execute batch executes: done, with the import hint and no batch', async () => {
		const before = stageOf(await run());
		const receipt = await execBatch(
			live.url,
			CHAIN_ID,
			safe,
			before.execute as SafeBatchStage,
			OWNERS.slice(0, 2),
		);
		expect(receipt.status).toBe('success');
		const report = await run();
		const op = stageOf(report);
		expect(op.id).toBe(operationId);
		expect(op.state).toBe('done');
		expect(op.schedule).toBeNull();
		expect(op.execute).toBeNull();
		expect(toMarkdown(report)).toContain('Executed on chain: run `cannon alter');
		// the timelock sent the calls
		expect(await read(fixtureAddress, abi, 'getValue')).toBe(42n);
		expect(await read(fixtureAddress, abi, 'getLimit', [7n])).toBe(5n);
	}, 180_000);

	it('a Safe without PROPOSER_ROLE: exit 1', async () => {
		const t2 = await deployTimelock(live.url, {
			minDelay: MIN_DELAY,
			proposers: [FIXTURE_ACCOUNT.address],
			executors: [safe],
		});
		const report = await run({ timelock: t2 });
		expect(exitCodeOf(report)).toBe(1);
		expect(report.safe!.errors.some((e) => e.detail.includes('PROPOSER_ROLE'))).toBe(true);
	}, 180_000);

	it('an open EXECUTOR_ROLE: execute is a cast send line', async () => {
		const t3 = await deployTimelock(live.url, {
			minDelay: MIN_DELAY,
			proposers: [safe],
			executors: [viem.zeroAddress],
		});
		const op = stageOf(await run({ timelock: t3 }));
		expect(op.state).toBe('unscheduled');
		expect(op.execute?.kind).toBe('send');
		expect(
			(op.execute as { command: string }).command.startsWith(`cast send ${t3} "executeBatch(`),
		).toBe(true);
	}, 180_000);

	it('--timelock-salt replaces the salt of the operation, and the id follows it', async () => {
		const t4 = await deployTimelock(live.url, {
			minDelay: MIN_DELAY,
			proposers: [safe],
			executors: [safe],
		});
		const salt = viem.keccak256(viem.toHex('the salt of the flag'));
		const derived = stageOf(await run({ timelock: t4 }));
		expect(derived.salt).not.toBe(salt);
		const op = stageOf(await run({ timelock: t4, timelockSalt: salt }));
		expect(op.salt).toBe(salt);
		expect(op.id).toBe(await hashOf(t4, op));
		expect(op.id).not.toBe(derived.id);
	}, 180_000);

	it('--timelock that is not a TimelockController fails the run', async () => {
		const eoa = SAFE_OWNERS[3].address;
		await expect(run({ timelock: eoa })).rejects.toThrow(
			`--timelock ${eoa} is not a TimelockController at block`,
		);
	}, 180_000);

	it('--timelock without --safe fails the run', async () => {
		await expect(run({ safe: undefined })).rejects.toThrow(new Error('--timelock needs --safe'));
	}, 180_000);

	it('a run with --timelock derives no account from a key and sends nothing', async () => {
		const { pub } = clients();
		const state = async () => ({
			block: await pub.getBlockNumber(),
			nonce: await safeNonce(),
			account: await pub.getTransactionCount({ address: FIXTURE_ACCOUNT.address }),
		});
		const src = await sources();
		const before = await state();
		const privateKeyToAccount = jest.spyOn(viemAccounts, 'privateKeyToAccount');
		const createWalletClient = jest.spyOn(viem, 'createWalletClient');
		let report;
		let keyCalls = -1;
		let calls: unknown[][] = [];
		try {
			report = await plan(options(), src);
		} finally {
			// read the spies before they are removed: `mockRestore` clears their calls
			keyCalls = privateKeyToAccount.mock.calls.length;
			calls = createWalletClient.mock.calls.slice();
			privateKeyToAccount.mockRestore();
			createWalletClient.mockRestore();
		}
		const after = await state();

		expect(stageOf(report).kind).toBe('timelock');
		expect(keyCalls).toBe(0);
		// the builder's wallet clients of the fork are for impersonated addresses (a string account), never for a key
		expect(calls.length).toBeGreaterThan(0);
		for (const [cfg] of calls as [{ account?: unknown }][])
			expect(typeof cfg?.account).toBe('string');
		expect(after).toEqual(before);
	}, 180_000);
});
