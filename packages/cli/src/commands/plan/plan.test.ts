import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import { DeploymentInfo, RawChainDefinition } from '@usecannon/builder';
import { CannonRpcNode, runRpc } from '../../rpc';
import commandsConfig from '../config';
import fixture from './__fixtures__/PlanFixture.json';
import {
	buildFixtureRecord,
	FIXTURE_ACCOUNT,
	fixtureClients,
	fixtureSources,
	fixtureStorage,
} from './__fixtures__/record';
import { plan, PlanOptions } from './index';
import { exitCodeOf } from './rows';

const CHAIN_ID = 13370;
const OWNER = viem.getAddress('0x0000000000000000000000000000000000000b0b');
const abi = fixture.abi as viem.Abi;

const def = (name: string, extra: Partial<RawChainDefinition> = {}): RawChainDefinition => ({
	name,
	version: '1.0.0',
	deploy: { fixture: { artifact: 'PlanFixture', args: [OWNER] } },
	invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
	...extra,
});

describe('plan() orchestration', () => {
	let node: CannonRpcNode;
	let url: string;
	let tmp: string;

	const options = (over: Partial<PlanOptions> = {}): PlanOptions => ({
		packageRef: 'unused:1.0.0',
		bytecode: true,
		...over,
	});

	beforeAll(async () => {
		node = await runRpc({ port: 0, chainId: CHAIN_ID });
		url = node.host;
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-plan-'));
	}, 60000);

	afterEach(() => {
		jest.restoreAllMocks();
	});

	afterAll(async () => {
		try {
			if (!node) return;
			const exited = new Promise((resolve) => node.once('exit', resolve));
			node.kill('SIGTERM');
			await exited;
		} finally {
			if (tmp) await fs.rm(tmp, { recursive: true, force: true });
		}
	}, 60_000);

	it('an untouched record: exit 0, no pending without a cannonfile', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-untouched'), storage);
		const report = await plan(
			options({ packageRef: 'plan-untouched:1.0.0' }),
			await fixtureSources(url, storage),
		);

		expect(exitCodeOf(report)).toBe(0);
		expect(report.pending).toEqual([]);
		expect(report.steps.map((s) => [s.step, s.status])).toEqual([
			['deploy.fixture', 'in-sync'],
			['invoke.setValue', 'in-sync'],
		]);
		expect(report.chainId).toBe(CHAIN_ID);
	});

	it('a removed step whose effect is live: drift, explained, conflicting orphan, exit 2', async () => {
		const raw = def('plan-orphan', {
			invoke: {
				setDelayInit: { target: ['fixture'], func: 'setDelay', args: ['0'] },
				setDelayTuned: {
					target: ['fixture'],
					func: 'setDelay',
					args: ['7'],
					depends: ['invoke.setDelayInit'],
				},
				setValue: { target: ['fixture'], func: 'setValue', args: ['42'] },
			},
		});
		const storage = fixtureStorage();
		const b = await buildFixtureRecord(url, raw, storage);
		const record: DeploymentInfo = JSON.parse(JSON.stringify(b.record));
		delete (record.def as any).invoke.setDelayTuned; // the state keeps the step: it is now an orphan
		const recordUrl = await storage.loader.put(record);

		const { chain, pub, wallet } = fixtureClients(url, CHAIN_ID);
		const hash = await wallet.writeContract({
			address: b.addresses.fixture,
			abi,
			functionName: 'setValue',
			args: [99n],
			chain,
		});
		await pub.waitForTransactionReceipt({ hash });

		const report = await plan(
			options({ packageRef: recordUrl! }),
			await fixtureSources(url, storage),
		);
		const row = (step: string) => report.steps.find((s) => s.step === step);

		expect(row('invoke.setValue')?.status).toBe('drift');
		expect(row('invoke.setDelayInit')).toMatchObject({
			status: 'drift',
			explainedBy: 'invoke.setDelayTuned',
		});
		expect(row('invoke.setDelayTuned')).toMatchObject({
			status: 'orphan',
			orphan: { conflicting: true },
		});
		expect(exitCodeOf(report)).toBe(2);
	});

	it('--block pins the checks: a change made after that block is not seen', async () => {
		const storage = fixtureStorage();
		const b = await buildFixtureRecord(url, def('plan-block'), storage);
		const { chain, pub, wallet } = fixtureClients(url, CHAIN_ID);
		const before = await pub.getBlockNumber();
		const hash = await wallet.writeContract({
			address: b.addresses.fixture,
			abi,
			functionName: 'setValue',
			args: [99n],
			chain,
		});
		await pub.waitForTransactionReceipt({ hash });

		const pinned = await plan(
			options({ packageRef: 'plan-block:1.0.0' }),
			await fixtureSources(url, storage, { block: before }),
		);
		expect(exitCodeOf(pinned)).toBe(0);
		expect(pinned.block).toBe(before.toString());

		const latest = await plan(
			options({ packageRef: 'plan-block:1.0.0' }),
			await fixtureSources(url, storage),
		);
		expect(exitCodeOf(latest)).toBe(2);
		expect(BigInt(latest.block)).toBeGreaterThan(before);
	});

	it('--cannonfile: a step the file adds is pending "added", exit 2', async () => {
		const storage = fixtureStorage();
		const raw = def('plan-pending');
		await buildFixtureRecord(url, raw, storage);
		const file = path.join(tmp, 'cannonfile.toml');
		await fs.writeFile(
			file,
			[
				'name = "plan-pending"',
				'version = "1.0.0"',
				'[deploy.fixture]',
				'artifact = "PlanFixture"',
				`args = ["${OWNER}"]`,
				'[invoke.setValue]',
				'target = ["fixture"]',
				'func = "setValue"',
				'args = ["42"]',
				'[invoke.setLimit]',
				'target = ["fixture"]',
				'func = "setLimit"',
				'args = ["7", "5"]',
				'',
			].join('\n'),
		);

		const report = await plan(
			options({ packageRef: 'plan-pending:1.0.0', cannonfile: file }),
			await fixtureSources(url, storage),
		);

		expect(report.pending).toEqual([{ step: 'invoke.setLimit', change: 'added' }]);
		expect(exitCodeOf(report)).toBe(2);
	});

	it('--chain-id other than the chain of the RPC: refused before the registry is asked', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-chain-flag'), storage);
		const getUrl = jest.spyOn(storage.registry, 'getUrl');
		await expect(
			plan(
				options({ packageRef: 'plan-chain-flag:1.0.0', chainId: 1 }),
				await fixtureSources(url, storage),
			),
		).rejects.toThrow(`the RPC at the given URL is chain ${CHAIN_ID}, but --chain-id is 1`);
		expect(getUrl).not.toHaveBeenCalled();
	});

	it('an ipfs:// record of another chain than the RPC: refused', async () => {
		const storage = fixtureStorage();
		const b = await buildFixtureRecord(url, def('plan-chain-record'), storage);
		const sources = await fixtureSources(url, storage);
		// the seam lets the chain be another one: the reader is the same, its chain id says 1
		await expect(
			plan(options({ packageRef: b.url }), { ...sources, chain: { ...sources.chain, chainId: 1 } }),
		).rejects.toThrow(
			`the RPC at the given URL is chain 1, but the package is deployed on chain ${CHAIN_ID}`,
		);
	});

	it('reads the chain through its sources only: plan() creates no viem client of its own', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-one-client'), storage);
		const sources = await fixtureSources(url, storage);
		const created = jest.spyOn(viem, 'createPublicClient');
		await plan(options({ packageRef: 'plan-one-client:1.0.0' }), sources);
		expect(created).not.toHaveBeenCalled();
	});

	it('--cannonfile: a pull step reads the registry of the sources, the one the record came from', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-pull-src'), storage);
		await buildFixtureRecord(
			url,
			{ name: 'plan-pull', version: '1.0.0', pull: { p: { source: 'plan-pull-src:1.0.0' } } },
			storage,
		);
		const file = path.join(tmp, 'pull.toml');
		await fs.writeFile(
			file,
			[
				'name = "plan-pull"',
				'version = "1.0.0"',
				'[pull.p]',
				'source = "plan-pull-src:1.0.0"',
				'',
			].join('\n'),
		);

		const report = await plan(
			options({ packageRef: 'plan-pull:1.0.0', cannonfile: file }),
			await fixtureSources(url, storage),
		);
		expect(report.pending).toEqual([]);
	});

	it('rows of a hints enumeration follow the walk rows and every order is its index', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-enum'), storage);
		const hints = path.join(tmp, 'hints.cjs');
		await fs.writeFile(
			hints,
			`module.exports = { enumerations: [
        async ({ results, read }) => {
          const value = await read(results[0].target.address, 'function getValue() view returns (uint256)', []);
          return [{ pkg: 'root', step: 'enum.seen:' + results.length + ':' + value, kind: 'enum', status: 'unchecked' }];
        },
        async () => [{ pkg: 'root', step: 'enum.second', kind: 'enum', status: 'unchecked' }],
      ] };`,
		);

		const report = await plan(
			options({ packageRef: 'plan-enum:1.0.0', hints }),
			await fixtureSources(url, storage),
		);

		expect(report.steps.map((s) => s.step)).toEqual([
			'deploy.fixture',
			'invoke.setValue',
			'enum.seen:2:42',
			'enum.second',
		]);
		expect(report.steps.map((s) => s.order)).toEqual([0, 1, 2, 3]);
	});

	it('enumerations see the walk rows already linked: the (enumeration) row of a list is among them', async () => {
		const storage = fixtureStorage();
		const member = '0x00000000000000000000000000000000000a11ce';
		await buildFixtureRecord(
			url,
			def('plan-enum-linked', {
				invoke: {
					setValue: { target: ['fixture'], func: 'setValue', args: ['42'] },
					allowA: { target: ['fixture'], func: 'addToAllowlist', args: [member] },
				},
			}),
			storage,
		);
		const hints = path.join(tmp, 'hints-enum-linked.cjs');
		await fs.writeFile(
			hints,
			`module.exports = { enumerations: [
        async ({ results }) => [{ pkg: 'root', step: 'enum.' + results.map((r) => r.step + '=' + r.status).join(','), status: 'unchecked' }],
      ] };`,
		);

		const report = await plan(
			options({ packageRef: 'plan-enum-linked:1.0.0', hints }),
			await fixtureSources(url, storage),
		);

		expect(report.steps.map((s) => s.step).find((n) => n.startsWith('enum.'))).toBe(
			'enum.deploy.fixture=in-sync,invoke.allowA=in-sync,invoke.setValue=in-sync,(enumeration)=in-sync',
		);
	});

	it('the RPC fails on the transport after the chain check: the report stands, its summary counts it, exit 1', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-rpc-down'), storage);
		const sources = await fixtureSources(url, storage);
		const down = () => Promise.reject(new viem.HttpRequestError({ url, status: 503 }));
		const report = await plan(options({ packageRef: 'plan-rpc-down:1.0.0' }), {
			...sources,
			chain: {
				chainId: sources.chain.chainId,
				blockNumber: sources.chain.blockNumber,
				call: down,
				getCode: down,
				getTransaction: down,
				getBlockTimestamp: down,
			},
		});

		expect(report.steps.map((s) => [s.step, s.status])).toEqual([
			['deploy.fixture', 'error'],
			['invoke.setValue', 'error'],
		]);
		expect(report.summary['rpc:transport-error']).toBeGreaterThanOrEqual(2);
		expect(exitCodeOf(report)).toBe(1);
	});

	it('a transport failure inside the read of a hints enumeration is counted: exit 1, the walk rows stand', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-enum-down'), storage);
		const hints = path.join(tmp, 'hints-enum-down.cjs');
		await fs.writeFile(
			hints,
			`module.exports = { enumerations: [
        async ({ results, read }) => read(results[0].target.address, 'function absent() view returns (uint256)', []),
      ] };`,
		);
		const sources = await fixtureSources(url, storage);
		const { chain } = sources;
		const report = await plan(options({ packageRef: 'plan-enum-down:1.0.0', hints }), {
			...sources,
			chain: {
				chainId: chain.chainId,
				blockNumber: chain.blockNumber,
				getCode: (a) => chain.getCode(a),
				getTransaction: (h) => chain.getTransaction(h),
				getBlockTimestamp: () => chain.getBlockTimestamp(),
				call: (a, fn, args) =>
					fn.name === 'absent'
						? Promise.reject(new viem.HttpRequestError({ url, status: 503 }))
						: chain.call(a, fn, args),
			},
		});

		expect(report.steps.slice(0, 2).map((s) => [s.step, s.status])).toEqual([
			['deploy.fixture', 'in-sync'],
			['invoke.setValue', 'in-sync'],
		]);
		expect(report.summary['rpc:transport-error']).toBe(1);
		expect(exitCodeOf(report)).toBe(1);
	});

	it('a failing enumeration is one error row; the other enumerations and the report stand', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-enum-fail'), storage);
		const hints = path.join(tmp, 'hints-enum-fail.cjs');
		await fs.writeFile(
			hints,
			`module.exports = { enumerations: [
        async () => { throw new Error('rate limited'); },
        async () => 'not rows',
        async () => [null],
        async () => [{ pkg: 'root', step: 'enum.good', kind: 'enum', status: 'unchecked' }],
      ] };`,
		);

		const report = await plan(
			options({ packageRef: 'plan-enum-fail:1.0.0', hints }),
			await fixtureSources(url, storage),
		);

		expect(report.steps.slice(2)).toEqual([
			{
				pkg: 'plan-enum-fail:1.0.0@main',
				step: '(enumeration 0)',
				kind: 'enumeration',
				status: 'error',
				order: 2,
				detail: 'rate limited',
			},
			{
				pkg: 'plan-enum-fail:1.0.0@main',
				step: '(enumeration 1)',
				kind: 'enumeration',
				status: 'error',
				order: 3,
				detail: 'an enumeration must return an array of rows',
			},
			{
				pkg: 'plan-enum-fail:1.0.0@main',
				step: '(enumeration 2)',
				kind: 'enumeration',
				status: 'error',
				order: 4,
				detail: 'row 0 is not a report row: not an object',
			},
			{ pkg: 'root', step: 'enum.good', kind: 'enumeration', status: 'unchecked', order: 5 },
		]);
		expect(report.steps.slice(0, 2).map((s) => [s.step, s.status])).toEqual([
			['deploy.fixture', 'in-sync'],
			['invoke.setValue', 'in-sync'],
		]);
		expect(exitCodeOf(report)).toBe(0);
	});

	it('--no-bytecode drops the bytecode row', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-flags'), storage);
		const report = await plan(
			options({ packageRef: 'plan-flags:1.0.0', bytecode: false }),
			await fixtureSources(url, storage),
		);
		expect(report.steps.map((s) => s.step)).toEqual(['invoke.setValue']);
	});

	it('--depth limits how far into cloned packages the walk goes', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-depth-child'), storage);
		await buildFixtureRecord(
			url,
			{
				name: 'plan-depth',
				version: '1.0.0',
				clone: { x: { source: 'plan-depth-child:1.0.0', target: 'plan-depth-cloned:1.0.0' } },
			},
			storage,
		);

		const rows = async (depth?: number) =>
			(
				await plan(
					options({ packageRef: 'plan-depth:1.0.0', depth }),
					await fixtureSources(url, storage),
				)
			).steps.map((s) => [s.pkg, s.step, s.status]);

		// the parent declares no step but the clone: every checked row comes from the cloned package
		expect(await rows()).toEqual([
			['plan-depth:1.0.0@main.x', 'deploy.fixture', 'in-sync'],
			['plan-depth:1.0.0@main.x', 'invoke.setValue', 'in-sync'],
		]);
		expect(await rows(0)).toEqual([['plan-depth:1.0.0@main', 'clone.x', 'unchecked']]);
	});

	it('a parent step that overwrites a slot its clone set: the clone row is superseded, exit 0', async () => {
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-supersede-child'), storage);
		const b = await buildFixtureRecord(
			url,
			{
				name: 'plan-supersede',
				version: '1.0.0',
				clone: {
					x: { source: 'plan-supersede-child:1.0.0', target: 'plan-supersede-cloned:1.0.0' },
				},
				// targets the cloned contract, so it sorts after the clone, as build() runs it
				invoke: { setAgain: { target: ['x.fixture'], func: 'setValue', args: ['43'] } },
			},
			storage,
		);
		const statuses = (r: Awaited<ReturnType<typeof plan>>) =>
			r.steps.map((s) => [s.pkg, s.step, s.status]);

		const run = await plan(
			options({ packageRef: 'plan-supersede:1.0.0' }),
			await fixtureSources(url, storage),
		);
		expect(statuses(run)).toEqual([
			['plan-supersede:1.0.0@main.x', 'deploy.fixture', 'in-sync'],
			['plan-supersede:1.0.0@main.x', 'invoke.setValue', 'superseded'],
			['plan-supersede:1.0.0@main', 'invoke.setAgain', 'in-sync'],
		]);
		expect(exitCodeOf(run)).toBe(0);

		// a third value on the chain: the parent's row judges and is drift, the clone's stays superseded
		const cloned = (b.record.state['clone.x'].artifacts as any).imports.x.contracts.fixture.address;
		const { chain, pub, wallet } = fixtureClients(url, CHAIN_ID);
		const hash = await wallet.writeContract({
			address: cloned,
			abi,
			functionName: 'setValue',
			args: [99n],
			chain,
		});
		await pub.waitForTransactionReceipt({ hash });
		const after = await plan(
			options({ packageRef: 'plan-supersede:1.0.0' }),
			await fixtureSources(url, storage),
		);
		expect(statuses(after)).toEqual([
			['plan-supersede:1.0.0@main.x', 'deploy.fixture', 'in-sync'],
			['plan-supersede:1.0.0@main.x', 'invoke.setValue', 'superseded'],
			['plan-supersede:1.0.0@main', 'invoke.setAgain', 'drift'],
		]);
		expect(exitCodeOf(after)).toBe(2);
	});

	describe('--safe flags', () => {
		const safeAddr = viem.getAddress('0x41675C099F32341bf84BFc5382aF534df5C7461a');
		const cannonfileOf = async (name: string) => {
			const file = path.join(tmp, `${name}.toml`);
			await fs.writeFile(
				file,
				[
					`name = "${name}"`,
					'version = "1.0.0"',
					'[deploy.fixture]',
					'artifact = "PlanFixture"',
					`args = ["${OWNER}"]`,
					'[invoke.setValue]',
					'target = ["fixture"]',
					'func = "setValue"',
					'args = ["42"]',
					'',
				].join('\n'),
			);
			return file;
		};

		it('--safe needs a record and a cannonfile', async () => {
			const storage = fixtureStorage();
			await buildFixtureRecord(url, def('plan-safe-needs'), storage);
			const sources = await fixtureSources(url, storage);
			const file = await cannonfileOf('plan-safe-needs');
			const fork = jest.spyOn(sources, 'fork');

			// a cannonfile run without a record
			await expect(plan(options({ packageRef: file, safe: safeAddr }), sources)).rejects.toThrow(
				/^--safe needs a package record and --cannonfile: .*plan-safe-needs\.toml is a cannonfile run without a record/,
			);
			// a record without --cannonfile
			await expect(
				plan(options({ packageRef: 'plan-safe-needs:1.0.0', safe: safeAddr }), sources),
			).rejects.toThrow(
				'--safe needs --cannonfile: the batches are the steps the cannonfile adds to the record',
			);
			expect(fork).not.toHaveBeenCalled();
		});

		it('--safe-nonce, --safe-signatures and --safe-multisend need --safe', async () => {
			const storage = fixtureStorage();
			await buildFixtureRecord(url, def('plan-safe-stray'), storage);
			const sources = await fixtureSources(url, storage);
			const ref = 'plan-safe-stray:1.0.0';
			await expect(plan(options({ packageRef: ref, safeNonce: 0n }), sources)).rejects.toThrow(
				new Error('--safe-nonce needs --safe'),
			);
			await expect(
				plan(options({ packageRef: ref, safeSignatures: 'sigs.json' }), sources),
			).rejects.toThrow(new Error('--safe-signatures needs --safe'));
			await expect(
				plan(options({ packageRef: ref, safeMultisend: safeAddr }), sources),
			).rejects.toThrow(new Error('--safe-multisend needs --safe'));
			await expect(
				plan(options({ packageRef: ref, safeNonce: 1n, safeMultisend: safeAddr }), sources),
			).rejects.toThrow(new Error('--safe-nonce, --safe-multisend need --safe'));
		});

		it('--timelock and --timelock-salt need --safe', async () => {
			const storage = fixtureStorage();
			await buildFixtureRecord(url, def('plan-safe-timelock-stray'), storage);
			const sources = await fixtureSources(url, storage);
			const ref = 'plan-safe-timelock-stray:1.0.0';
			const timelock = '0x' + 'ab'.repeat(20);
			const timelockSalt = '0x' + '00'.repeat(32);
			await expect(
				plan(options({ packageRef: ref, timelock: viem.getAddress(timelock) }), sources),
			).rejects.toThrow(new Error('--timelock needs --safe'));
			await expect(
				plan(
					options({
						packageRef: ref,
						timelock: viem.getAddress(timelock),
						timelockSalt: timelockSalt as viem.Hex,
					}),
					sources,
				),
			).rejects.toThrow(new Error('--timelock, --timelock-salt need --safe'));
		});

		it('--safe on an address that is not a Safe is refused before the fork', async () => {
			const storage = fixtureStorage();
			await buildFixtureRecord(url, def('plan-safe-eoa'), storage);
			const sources = await fixtureSources(url, storage);
			const file = await cannonfileOf('plan-safe-eoa');
			const fork = jest.spyOn(sources, 'fork');
			const eoa = FIXTURE_ACCOUNT.address;
			await expect(
				plan(options({ packageRef: 'plan-safe-eoa:1.0.0', cannonfile: file, safe: eoa }), sources),
			).rejects.toThrow(`--safe ${eoa} is not a Safe at block ${sources.chain.blockNumber}`);
			expect(fork).not.toHaveBeenCalled();
		});
	});

	it('is read-only: no wallet client, no account from a key, and the command has no key option', async () => {
		const wallet = jest.spyOn(viem, 'createWalletClient');
		const account = jest.spyOn(viemAccounts, 'privateKeyToAccount');
		const storage = fixtureStorage();
		await buildFixtureRecord(url, def('plan-readonly'), storage);
		wallet.mockClear();
		account.mockClear();

		await plan(options({ packageRef: 'plan-readonly:1.0.0' }), await fixtureSources(url, storage));
		expect(wallet).not.toHaveBeenCalled();
		expect(account).not.toHaveBeenCalled();

		// the cannonfile (pending runtime) and hints (their reads) paths create no signer either
		await buildFixtureRecord(url, def('plan-readonly-file'), storage);
		const file = path.join(tmp, 'readonly.toml');
		await fs.writeFile(
			file,
			[
				'name = "plan-readonly-file"',
				'version = "1.0.0"',
				'[deploy.fixture]',
				'artifact = "PlanFixture"',
				`args = ["${OWNER}"]`,
				'[invoke.setValue]',
				'target = ["fixture"]',
				'func = "setValue"',
				'args = ["43"]',
				'',
			].join('\n'),
		);
		const hints = path.join(tmp, 'readonly-hints.cjs');
		await fs.writeFile(
			hints,
			`module.exports = {
        checks: { setValue: async ({ read, address }) => { await read(address, 'getValue() view returns (uint256)', []); return null; } },
        enumerations: [async ({ results, read }) => { await read(results[0].target.address, 'getValue() view returns (uint256)', []); return []; }],
      };`,
		);
		wallet.mockClear();
		account.mockClear();
		const run = await plan(
			options({ packageRef: 'plan-readonly-file:1.0.0', cannonfile: file, hints }),
			await fixtureSources(url, storage),
		);
		expect(run.pending).toEqual([{ step: 'invoke.setValue', change: 'changed' }]);
		expect(wallet).not.toHaveBeenCalled();
		expect(account).not.toHaveBeenCalled();
		const flags = (commandsConfig.plan.options ?? []).map((o) => o.flags);
		expect(flags.length).toBeGreaterThan(5);
		expect(flags).toEqual(
			expect.arrayContaining([
				'--safe <address>',
				'--safe-nonce <n>',
				'--safe-signatures <file>',
				'--safe-multisend <address>',
				'--timelock <address>',
				'--timelock-salt <salt>',
			]),
		);
		expect(flags.filter((f) => /key|signer|sender/i.test(f))).toEqual([]);
	});
});
