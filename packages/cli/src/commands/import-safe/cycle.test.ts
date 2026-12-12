import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import toml from '@iarna/toml';
import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import {
	ChainBuilderRuntime,
	ChainDefinition,
	DeploymentInfo,
	RawChainDefinition,
} from '@usecannon/builder';
import { alter } from '../alter';
import { LocalRegistry } from '../../registry';
import { build } from '../build';
import { plan } from '../plan';
import { toJson } from '../plan/report';
import { exitCodeOf } from '../plan/rows';
import { resolveCliSettings } from '../../settings';
import * as consoleModule from '../../util/console';
import flowFixture from '../plan/__fixtures__/SafeFlowFixture.json';
import {
	FIXTURE_ACCOUNT,
	fixtureClients,
	fixtureSources,
	localFixtureStorage,
} from '../plan/__fixtures__/record';
import { execBatch } from '../plan/__fixtures__/safe';
import type { PlanReport } from '../plan/types';
import type { SafeBatchStage, SignerStage, TimelockStage } from '../plan/safe/types';
import { flowDef, startFlow } from './__fixtures__/flow';

const CHAIN_ID = 31337;
const NAME = 'safe-flow';
const REF = `${NAME}:1.0.0`;
const flowAbi = flowFixture.abi as viem.Abi;
const NONCE_ABI = viem.parseAbi(['function nonce() view returns (uint256)']);

const ENV = [
	'CANNON_DIRECTORY',
	'CANNON_REGISTRY_PRIORITY',
	'CANNON_RPC_URL',
	'CANNON_REGISTRY_ADDRESS',
	'CANNON_REGISTRY_RPC_URL',
	'CANNON_REGISTRY_CHAIN_ID',
] as const;

describe('cannon alter import-safe: a partial build, the Safe and the timelock execute, the build completes', () => {
	const exitCodeBefore = process.exitCode;
	const envBefore = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
	let flow: Awaited<ReturnType<typeof startFlow>>;
	let tmp: string;
	let cannonDirectory: string;
	let cannonfile: string;
	let rawDef: RawChainDefinition;
	let storage: ReturnType<typeof localFixtureStorage>;
	let clients: ReturnType<typeof fixtureClients>;
	let planFile: string;
	let report: PlanReport;
	let batch: SafeBatchStage;
	let operation: TimelockStage;
	let safeNonce: bigint;
	let urlBefore: string;
	let urlImported: string;
	let hashes: { bySafe: string; byOwner: string };

	// The registry providers a run creates (eth-provider) re-arm a reconnect timer for ever and are not reachable from
	// here to close. The timers are recorded, and unref'd at teardown, so they do not keep the jest worker alive.
	const realSetTimeout = global.setTimeout;
	const timers = new Set<ReturnType<typeof setTimeout>>();
	let tornDown = false;

	const cliSettings = () => resolveCliSettings({});

	/** the record the local registry holds for the package, as a reader loads it, and its url */
	const readRecord = async (): Promise<{ url: string; info: DeploymentInfo }> => {
		const url = (await storage.registry.getUrl(`${REF}@main`, CHAIN_ID)).url!;
		const runtime = new ChainBuilderRuntime(
			{
				provider: clients.pub,
				chainId: CHAIN_ID,
				snapshots: false,
				allowPartialDeploy: false,
				getSigner: async () => ({ wallet: clients.wallet, address: FIXTURE_ACCOUNT.address }),
			},
			storage.registry,
			{ [storage.scheme]: storage.loader },
			storage.scheme,
		);
		return { url, info: (await runtime.readBlob(url)) as DeploymentInfo };
	};

	const cannonBuild = (extra: Partial<Parameters<typeof build>[0]> = {}) =>
		build({
			provider: clients.pub,
			def: new ChainDefinition(rawDef),
			packageDefinition: { name: NAME, version: '1.0.0', preset: 'main', settings: {} },
			pkgInfo: {},
			getArtifact: async (name: string) => {
				if (name !== 'SafeFlowFixture') throw new Error(`no fixture artifact ${name}`);
				return { ...flowFixture, abi: flowAbi, bytecode: flowFixture.bytecode as viem.Hex };
			},
			getSigner: async (addr: viem.Address) =>
				(viem.isAddressEqual(addr, FIXTURE_ACCOUNT.address)
					? { wallet: clients.wallet, address: FIXTURE_ACCOUNT.address }
					: null) as never,
			getDefaultSigner: async () => ({ wallet: clients.wallet, address: FIXTURE_ACCOUNT.address }),
			plugins: false,
			registryPriority: 'offline',
			rpcUrl: flow.live.url,
			...extra,
		});

	const runPlan = async () =>
		plan(
			{
				packageRef: REF,
				bytecode: true,
				cannonfile,
				safe: flow.safe,
				timelock: flow.timelock,
			},
			await fixtureSources(flow.live.url, storage),
		);

	const importSafe = (file: string) =>
		alter(`${NAME}:1.0.0`, [], CHAIN_ID, cliSettings(), {}, 'import-safe', [file], {});

	const getter = (name: string) =>
		clients.pub.readContract({
			address: contractAddress,
			abi: flowAbi,
			functionName: name,
		}) as Promise<bigint>;
	let contractAddress: viem.Address;

	beforeAll(async () => {
		global.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
			const timer = realSetTimeout(...args);
			if (tornDown) timer.unref();
			else timers.add(timer);
			return timer;
		}) as typeof setTimeout;
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-import-safe-cycle-'));
		cannonDirectory = path.join(tmp, 'cannon');
		await fs.mkdir(cannonDirectory, { recursive: true });
		// a fresh version stamp: the preAction version check then looks nothing up (no DNS, no `npm view`)
		await fs.writeFile(
			path.join(cannonDirectory, 'version'),
			`0.0.0:${Math.floor(Date.now() / 1000)}`,
		);
		flow = await startFlow(CHAIN_ID);
		process.env.CANNON_DIRECTORY = cannonDirectory;
		process.env.CANNON_REGISTRY_PRIORITY = 'offline';
		process.env.CANNON_RPC_URL = flow.live.url;
		// the CLI builds its registry providers before it looks at the priority: point them at the local node, so no
		// run reaches a public RPC
		process.env.CANNON_REGISTRY_ADDRESS = viem.getAddress(
			'0x0000000000000000000000000000000000000c0c',
		);
		process.env.CANNON_REGISTRY_RPC_URL = flow.live.url;
		process.env.CANNON_REGISTRY_CHAIN_ID = String(CHAIN_ID);
		storage = localFixtureStorage(cannonDirectory);
		clients = fixtureClients(flow.live.url, CHAIN_ID);
		// `cannon build` reads the registry contract before it builds: a stub with an empty answer (no package, owner 0)
		// stands in for it, as in the `examples/plan-gate` README
		const word = (n: number) => n.toString(16).padStart(64, '0');
		const emptyRecord = [32, 0, 160, 192, 0, 0, 0, 0].map(word).join('');
		await clients.pub.request({
			method: 'anvil_setCode',
			params: [process.env.CANNON_REGISTRY_ADDRESS, `0x61010080600c6000396000f3${emptyRecord}`],
		} as never);
		rawDef = flowDef({
			name: NAME,
			safe: flow.safe,
			timelock: flow.timelock,
			eoa: FIXTURE_ACCOUNT.address,
		});
		cannonfile = path.join(tmp, 'cannonfile.toml');
		await fs.writeFile(cannonfile, toml.stringify(rawDef as never));
		planFile = path.join(tmp, 'plan.json');
	}, 180_000);

	beforeEach(() => {
		process.exitCode = undefined;
	});

	afterEach(() => {
		process.exitCode = undefined;
		jest.restoreAllMocks();
	});

	afterAll(async () => {
		process.exitCode = exitCodeBefore;
		for (const k of ENV) {
			if (envBefore[k] === undefined) delete process.env[k];
			else process.env[k] = envBefore[k];
		}
		try {
			await flow?.live.stop();
		} finally {
			if (tmp) await fs.rm(tmp, { recursive: true, force: true });
		}
		// after the node is gone the providers fail and re-arm: whatever they arm from now on is unref'd as it is created
		tornDown = true;
		timers.forEach((t) => t.unref());
		global.setTimeout = realSetTimeout;
	}, 60_000);

	it('cannon build with the EOA key writes a partial record', async () => {
		await cannonBuild();
		const { info } = await readRecord();
		expect(info.status).toBe('partial');
		expect(Object.keys(info.state)).toContain('deploy.flow');
		for (const step of ['invoke.bySafe', 'invoke.bySafeAgain', 'invoke.byOwner', 'invoke.after']) {
			expect(info.state[step]).toBeUndefined();
		}
		contractAddress = info.state['deploy.flow'].artifacts.contracts!.SafeFlowFixture
			? info.state['deploy.flow'].artifacts.contracts!.SafeFlowFixture.address
			: Object.values(info.state['deploy.flow'].artifacts.contracts!)[0].address;
	}, 120_000);

	it('plan shows the Safe batch, the timelock operation and the EOA stage', async () => {
		safeNonce = (await clients.pub.readContract({
			address: flow.safe,
			abi: NONCE_ABI,
			functionName: 'nonce',
		})) as bigint;
		report = await runPlan();
		const stages = report.safe!.stages;
		expect(stages.map((s) => s.kind)).toEqual(['batch', 'timelock', 'signer']);
		batch = stages[0] as SafeBatchStage;
		expect(batch.calls.map((c) => c.step)).toEqual(['invoke.bySafe', 'invoke.bySafeAgain']);
		expect(batch.nonce).toBe(String(safeNonce));
		operation = stages[1] as TimelockStage;
		expect(operation.state).toBe('unscheduled');
		expect(operation.schedule!.nonce).toBe(String(safeNonce + 1n));
		expect((operation.execute as SafeBatchStage).nonce).toBe(String(safeNonce + 2n));
		expect((stages[2] as SignerStage).calls.map((c) => c.step)).toEqual(['invoke.after']);
		expect(exitCodeOf(report)).toBe(2);
		await fs.writeFile(planFile, toJson(report));
	}, 120_000);

	it('import-safe before execution imports nothing and writes nothing', async () => {
		urlBefore = (await readRecord()).url;
		// the same content has the same url: the registry is what shows that no write was made
		const publish = jest.spyOn(LocalRegistry.prototype, 'publish');
		const answer = await importSafe(planFile);
		expect(answer).toBe(urlBefore);
		expect((await readRecord()).url).toBe(urlBefore);
		expect(publish).not.toHaveBeenCalled();
		expect(process.exitCode).not.toBe(1);
	}, 120_000);

	it('the owners sign with anvil keys and execTransaction runs the batch and the schedule', async () => {
		const run = await execBatch(flow.live.url, CHAIN_ID, flow.safe, batch, flow.owners.slice(0, 2));
		expect(run.status).toBe('success');
		const schedule = await execBatch(
			flow.live.url,
			CHAIN_ID,
			flow.safe,
			operation.schedule!,
			flow.owners.slice(0, 2),
		);
		expect(schedule.status).toBe('success');
		// the call came from the Safe, otherwise `setBySafe` had reverted
		expect(await getter('bySafe')).toBe(12n);
	}, 120_000);

	it('after evm_increaseTime the execute batch runs the operation', async () => {
		await clients.pub.request({ method: 'evm_increaseTime', params: [3600] } as never);
		await clients.pub.request({ method: 'evm_mine', params: [] } as never);
		const executed = await execBatch(
			flow.live.url,
			CHAIN_ID,
			flow.safe,
			operation.execute as SafeBatchStage,
			flow.owners.slice(0, 2),
		);
		expect(executed.status).toBe('success');
		// the call came from the timelock, otherwise `setByOwner` had reverted
		expect(await getter('byOwner')).toBe(22n);
	}, 120_000);

	it('import-safe imports the batch and the operation', async () => {
		const answer = await importSafe(planFile);
		expect(answer).not.toBe(urlBefore);
		const { url, info } = await readRecord();
		urlImported = url;
		expect(answer).toBe(url);
		expect(info.status).toBe('partial');
		for (const step of ['invoke.bySafe', 'invoke.bySafeAgain', 'invoke.byOwner']) {
			expect(info.state[step]).toBeDefined();
		}
		expect(info.state['invoke.after']).toBeUndefined();
		// what the builder's importExisting records: the events as the record read back from the registry holds them
		expect(info.state['invoke.bySafe'].artifacts.txns!.bySafe.events).toEqual({
			SetBySafe: [{ name: 'SetBySafe', args: ['11'] }],
		});
		hashes = {
			bySafe: info.state['invoke.bySafe'].artifacts.txns!.bySafe.hash,
			byOwner: info.state['invoke.byOwner'].artifacts.txns!.byOwner.hash,
		};
		expect(process.exitCode).not.toBe(1);
	}, 120_000);

	it('import-safe creates no wallet client and derives no account', async () => {
		const wallet = jest.spyOn(viem, 'createWalletClient');
		const account = jest.spyOn(viemAccounts, 'privateKeyToAccount');
		const answer = await importSafe(planFile);
		expect(wallet).not.toHaveBeenCalled();
		expect(account).not.toHaveBeenCalled();
		expect(answer).toBeTruthy();
	}, 120_000);

	it('cannon build continues: the EOA step runs and the record is complete', async () => {
		await cannonBuild();
		const { info } = await readRecord();
		expect(info.status).toBe('complete');
		expect(await getter('afterValue')).toBe(33n);
		// the build did not run the imported steps again
		expect(info.state['invoke.bySafe'].artifacts.txns!.bySafe.hash).toBe(hashes.bySafe);
		expect(info.state['invoke.byOwner'].artifacts.txns!.byOwner.hash).toBe(hashes.byOwner);
		expect(urlImported).toBeTruthy();
	}, 120_000);

	it('plan over the complete record has no changes and exits 0', async () => {
		const after = await runPlan();
		expect(after.safe?.stages ?? []).toEqual([]);
		expect(after.pending).toEqual([]);
		expect(exitCodeOf(after)).toBe(0);
	}, 120_000);

	describe('the command checks', () => {
		const copy = async (edit: (file: PlanReport) => void) => {
			const file = JSON.parse(await fs.readFile(planFile, 'utf8')) as PlanReport;
			edit(file);
			const target = path.join(tmp, `plan-${Math.random().toString(36).slice(2)}.json`);
			await fs.writeFile(target, JSON.stringify(file));
			return target;
		};

		it('a plan.json of another package leaves the record untouched', async () => {
			const other = await copy((f) => {
				f.package = 'other-package:1.0.0@main';
			});
			const before = (await readRecord()).url;
			await expect(importSafe(other)).rejects.toThrow('is for package');
			expect((await readRecord()).url).toBe(before);
		}, 120_000);

		it('import-safe with --subpkg is refused', async () => {
			await expect(
				alter(REF, ['clone.x'], CHAIN_ID, cliSettings(), {}, 'import-safe', [planFile], {}),
			).rejects.toThrow('import-safe works on the root package; --subpkg is not supported');
		});

		it('import-safe needs exactly one argument', async () => {
			await expect(
				alter(REF, [], CHAIN_ID, cliSettings(), {}, 'import-safe', [], {}),
			).rejects.toThrow('incorrect number of arguments for import-safe. Should be <plan.json>');
			await expect(
				alter(REF, [], CHAIN_ID, cliSettings(), {}, 'import-safe', [planFile, planFile], {}),
			).rejects.toThrow('incorrect number of arguments for import-safe. Should be <plan.json>');
		});

		it('errors with nothing imported set exit code 1 and write nothing', async () => {
			const before = (await readRecord()).url;
			const broken = await copy((f) => {
				for (const stage of f.safe!.stages) {
					if (stage.kind === 'batch') stage.calls[0].step = 'invoke.ghost';
					if (stage.kind === 'timelock') stage.calls[0].step = 'invoke.ghost';
				}
			});
			const publish = jest.spyOn(LocalRegistry.prototype, 'publish');
			expect(await importSafe(broken)).toBe(before);
			expect(process.exitCode).toBe(1);
			expect(publish).not.toHaveBeenCalled();
		}, 120_000);

		it('an error of a unit sets exit code 1 and the rest is imported', async () => {
			const before = await readRecord();
			expect(before.info.state['invoke.byOwner']).toBeDefined();
			const broken = await copy((f) => {
				const first = f.safe!.stages[0] as SafeBatchStage;
				first.calls[0].step = 'invoke.ghost';
			});
			const printed = jest.spyOn(console, 'log').mockImplementation(() => undefined);
			const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
			// the same content has the same url: the registry is what shows that the record was written
			const publish = jest.spyOn(LocalRegistry.prototype, 'publish');
			await importSafe(broken);
			expect(process.exitCode).toBe(1);
			expect(publish).toHaveBeenCalledTimes(1);
			expect(warned.mock.calls.map((c) => String(c[0])).join('\n')).toContain('invoke.ghost');
			const lines = printed.mock.calls.map((c) => String(c[0]));
			expect(lines).toContainEqual(
				expect.stringContaining(`imported: timelock operation ${operation.id}: invoke.byOwner`),
			);
			expect(lines.some((l) => l.startsWith('imported: batch'))).toBe(false);
			const { info } = await readRecord();
			expect(info.state['invoke.byOwner']).toBeDefined();
		}, 120_000);
	});

	describe('build() and the signal hold', () => {
		// the real hold, with the release it hands out recorded
		const spyHold = () => {
			const real = consoleModule.holdSignalExit;
			const releases: jest.Mock[] = [];
			const hold = jest.spyOn(consoleModule, 'holdSignalExit').mockImplementation(() => {
				const release = jest.fn(real());
				releases.push(release);
				return release;
			});
			return { hold, releases };
		};

		const signalListeners = () => [
			process.listenerCount('SIGINT'),
			process.listenerCount('SIGTERM'),
		];

		it('a live build takes the hold once and releases it', async () => {
			const { hold, releases } = spyHold();
			const listeners = signalListeners();
			await cannonBuild();
			expect(hold).toHaveBeenCalledTimes(1);
			expect(releases).toHaveLength(1);
			expect(releases[0]).toHaveBeenCalledTimes(1);
			expect(signalListeners()).toEqual(listeners);
		}, 120_000);

		it('a dry-run build takes no hold and adds no signal listener', async () => {
			const { hold } = spyHold();
			const listeners = signalListeners();
			const during: number[][] = [];
			jest.spyOn(ChainBuilderRuntime.prototype, 'recordMisc').mockImplementationOnce(async () => {
				during.push(signalListeners());
				return '';
			});
			await cannonBuild({ dryRun: true });
			expect(during).toEqual([listeners]);
			expect(hold).not.toHaveBeenCalled();
		}, 120_000);

		it('a live build that throws releases the hold and its signal listeners', async () => {
			const { hold, releases } = spyHold();
			const listeners = signalListeners();
			jest
				.spyOn(ChainBuilderRuntime.prototype, 'recordMisc')
				.mockRejectedValueOnce(new Error('the misc record could not be written'));
			await expect(cannonBuild()).rejects.toThrow('the misc record could not be written');
			expect(hold).toHaveBeenCalledTimes(1);
			expect(releases[0]).toHaveBeenCalledTimes(1);
			expect(signalListeners()).toEqual(listeners);
		}, 120_000);
	});
});
