import _ from 'lodash';
import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import { broadcastTransaction, ChainDefinition, RawChainDefinition } from '@usecannon/builder';
import { spawnAnvil } from '../__fixtures__/anvil';
import fixture from '../__fixtures__/PlanFixture.json';
import {
	buildFixtureRecord,
	fixtureClients,
	fixtureSources,
	fixtureStorage,
} from '../__fixtures__/record';
import { forkAt, Fork } from '../fork';
import { callLogs, captureBuild, recordingClient } from './capture';
import type { CapturedTx } from './types';

const CHAIN_ID = 13370;
const SAFE = viem.getAddress('0x0000000000000000000000000000000000005afe');
const OTHER = viem.getAddress('0x0000000000000000000000000000000000000b0b');

const setValue = (v: string) =>
	viem.encodeFunctionData({
		abi: fixture.abi as viem.Abi,
		functionName: 'setValue',
		args: [BigInt(v)],
	});

// each test deploys at its own CREATE2 address (the salt): the live chain is shared and a second deploy would collide
const base = (name: string): RawChainDefinition => ({
	name,
	version: '1.0.0',
	deploy: { fixture: { artifact: 'PlanFixture', args: [SAFE], create2: true, salt: name } },
	invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
});

describe('captureBuild', () => {
	let live: { url: string; stop(): Promise<void> };
	let clients: ReturnType<typeof fixtureClients>;
	let fork: Fork | undefined;

	beforeAll(async () => {
		live = await spawnAnvil({ chainId: CHAIN_ID });
		clients = fixtureClients(live.url, CHAIN_ID);
	}, 60_000);

	afterEach(async () => {
		jest.restoreAllMocks();
		await fork?.close();
		fork = undefined;
	}, 60_000);

	afterAll(async () => {
		await live?.stop();
	}, 60_000);

	const run = async (name: string, next: RawChainDefinition) => {
		const storage = fixtureStorage();
		const built = await buildFixtureRecord(live.url, base(name), storage);
		const sources = await fixtureSources(live.url, storage);
		fork = await forkAt(live.url, { chainId: CHAIN_ID, block: sources.chain.blockNumber });
		const capture = await captureBuild({
			record: built.record,
			def: new ChainDefinition(next),
			chainId: CHAIN_ID,
			fork,
			storage: sources.storage,
			getArtifact: (n) => sources.artifact(n, 'cannonfile.toml'),
			defaultSigner: SAFE,
		});
		return { capture, built };
	};

	it('captures the sends of the changed steps in order, with step and sender', async () => {
		const next = base('capture-order');
		next.invoke!.setValue.args = ['43'];
		next.invoke!.fromOther = {
			target: ['fixture'],
			func: 'setValue',
			args: ['44'],
			from: OTHER.toLowerCase(),
			depends: ['invoke.setValue'],
		};
		next.invoke!.afterOther = {
			target: ['fixture'],
			func: 'setValue',
			args: ['45'],
			depends: ['invoke.fromOther'],
		};

		const { capture, built } = await run('capture-order', next);

		const to = built.addresses.fixture;
		const hashes = capture.txs.map((t) => t.hash);
		expect(hashes.every((h) => /^0x[0-9a-f]{64}$/.test(h!))).toBe(true);
		expect(new Set(hashes).size).toBe(3);
		expect(capture.txs).toEqual([
			{
				step: 'invoke.setValue',
				from: SAFE,
				to,
				data: setValue('43'),
				value: 0n,
				hash: hashes[0],
				logs: [],
			},
			{
				step: 'invoke.fromOther',
				from: OTHER,
				to,
				data: setValue('44'),
				value: 0n,
				hash: hashes[1],
				logs: [],
			},
			{
				step: 'invoke.afterOther',
				from: SAFE,
				to,
				data: setValue('45'),
				value: 0n,
				hash: hashes[2],
				logs: [],
			},
		]);
		expect(Object.fromEntries(capture.failed)).toEqual({});
		expect(capture.unattributed).toEqual([]);
		expect(Object.keys(capture.state)).toEqual(
			expect.arrayContaining(['deploy.fixture', 'invoke.afterOther']),
		);
	}, 120_000);

	it('a captured send carries its hash and the (address, topic0) of its logs', async () => {
		const next = base('capture-logs');
		next.invoke!.setValue.args = ['43'];
		next.invoke!.setDelay = {
			target: ['fixture'],
			func: 'setDelay',
			args: ['9'],
			depends: ['invoke.setValue'],
		};

		const { capture, built } = await run('capture-logs', next);

		expect(Object.fromEntries(capture.failed)).toEqual({});
		const [first, second] = capture.txs;
		expect(first.step).toBe('invoke.setValue');
		expect(first.logs).toEqual([]);
		expect(second.step).toBe('invoke.setDelay');
		expect(second.hash).toMatch(/^0x[0-9a-f]{64}$/);
		const receipt = await fork!.client.getTransactionReceipt({ hash: second.hash! });
		expect(receipt.transactionHash).toBe(second.hash);
		expect(second.logs).toEqual([
			{
				address: built.addresses.fixture,
				topic0: viem.keccak256(viem.toHex('DelaySet(uint256)')),
			},
		]);
	}, 120_000);

	it('captureBuild leaves the record untouched', async () => {
		const next = base('capture-record');
		next.invoke!.setValue.args = ['43'];
		const storage = fixtureStorage();
		const built = await buildFixtureRecord(live.url, base('capture-record'), storage);
		const sources = await fixtureSources(live.url, storage);
		fork = await forkAt(live.url, { chainId: CHAIN_ID, block: sources.chain.blockNumber });
		const before = _.cloneDeep(built.record);

		const capture = await captureBuild({
			record: built.record,
			def: new ChainDefinition(next),
			chainId: CHAIN_ID,
			fork,
			storage: sources.storage,
			getArtifact: (n) => sources.artifact(n, 'cannonfile.toml'),
			defaultSigner: SAFE,
		});

		expect(capture.txs.map((t) => t.step)).toEqual(['invoke.setValue']);
		expect(built.record).toEqual(before);
	}, 120_000);

	it('callLogs keeps an anonymous log as topic0 null, in receipt order', () => {
		const a = '0x00000000000000000000000000000000000000aa';
		const b = '0x00000000000000000000000000000000000000bb';
		const t1 = viem.keccak256(viem.toHex('One()'));
		const t2 = viem.keccak256(viem.toHex('Two()'));
		const x = viem.keccak256(viem.toHex('Indexed'));

		expect(
			callLogs([
				{ address: a, topics: [t1, x] },
				{ address: b, topics: [] },
				{ address: a, topics: [t2] },
			]),
		).toEqual([
			{ address: viem.getAddress(a), topic0: t1 },
			{ address: viem.getAddress(b), topic0: null },
			{ address: viem.getAddress(a), topic0: t2 },
		]);
	});

	it('a step that reverts on the fork is failed, and the build goes on', async () => {
		const next = base('capture-revert');
		next.invoke!.setValue.args = ['43'];
		// setValue is not payable
		next.invoke!.pay = {
			target: ['fixture'],
			func: 'setValue',
			args: ['1'],
			value: '1',
			depends: ['invoke.setValue'],
		};
		next.invoke!.independent = {
			target: ['fixture'],
			func: 'setValue',
			args: ['46'],
			depends: ['invoke.setValue'],
		};

		const { capture } = await run('capture-revert', next);

		expect(Array.from(capture.failed.keys())).toEqual(['invoke.pay']);
		expect(capture.failed.get('invoke.pay')).toMatch(/revert/i);
		expect(capture.txs.map((t) => t.step)).toContain('invoke.independent');
		expect(capture.txs.find((t) => t.step === 'invoke.independent')!.data).toBe(setValue('46'));
	}, 120_000);

	it('keeps the value of a send', async () => {
		const next = base('capture-value');
		// a call to an account without code succeeds with any value
		next.invoke!.pay = {
			target: [OTHER.toLowerCase()],
			abi: 'fixture',
			func: 'setValue',
			args: ['1'],
			value: '7',
			depends: ['invoke.setValue'],
		} as any;

		const { capture } = await run('capture-value', next);

		expect(Object.fromEntries(capture.failed)).toEqual({});
		expect(capture.txs).toEqual([
			{
				step: 'invoke.pay',
				from: SAFE,
				to: OTHER,
				data: setValue('1'),
				value: 7n,
				hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
				logs: [],
			},
		]);
	}, 120_000);

	it('captures a contract creation with no `to`, and a CREATE2 deploy through its factory', async () => {
		const next = base('capture-deploy');
		next.deploy!.fixture.args = [OTHER];
		next.deploy!.plain = { artifact: 'PlanFixture', args: [OTHER] };

		const { capture, built } = await run('capture-deploy', next);

		expect(Object.fromEntries(capture.failed)).toEqual({});
		const create = capture.txs.find((t) => t.step === 'deploy.plain')!;
		expect(create.to).toBeNull();
		expect(create.from).toBe(SAFE);
		expect(create.value).toBe(0n);
		expect(create.data.startsWith(fixture.bytecode.slice(0, 66))).toBe(true);
		const viaFactory = capture.txs.filter((t) => t.step === 'deploy.fixture');
		expect(viaFactory.length).toBeGreaterThan(0);
		for (const t of viaFactory) {
			expect(t.to).not.toBeNull();
			expect(t.data).not.toBe('0x');
		}
		expect(built.addresses.fixture).toBeDefined();
	}, 120_000);

	it('sends nothing to the live chain and writes nothing outside memory', async () => {
		const next = base('capture-quiet');
		next.invoke!.setValue.args = ['43'];
		next.clone = {
			sub: {
				source: 'capture-quiet-sub:1.0.0',
				target: 'capture-quiet-copy:1.0.0',
				chainId: CHAIN_ID,
			} as any,
		};
		const storage = fixtureStorage();
		await buildFixtureRecord(
			live.url,
			{ name: 'capture-quiet-sub', version: '1.0.0', var: { n: { x: '1' } } },
			storage,
		);
		const built = await buildFixtureRecord(live.url, base('capture-quiet'), storage);
		const sources = await fixtureSources(live.url, storage);
		const head = await clients.pub.getBlockNumber();
		const nonce = await clients.pub.getTransactionCount({
			address: clients.wallet.account.address,
		});
		const put = jest.spyOn(storage.loader, 'put');
		const publish = jest.spyOn(storage.registry, 'publish');
		const account = jest.spyOn(viemAccounts, 'privateKeyToAccount');
		fork = await forkAt(live.url, { chainId: CHAIN_ID, block: head });

		const capture = await captureBuild({
			record: built.record,
			def: new ChainDefinition(next),
			chainId: CHAIN_ID,
			fork,
			storage: sources.storage,
			getArtifact: (n) => sources.artifact(n, 'cannonfile.toml'),
			defaultSigner: SAFE,
		});

		expect(capture.txs.map((t) => t.step)).toEqual(['invoke.setValue']);
		expect(Object.keys(capture.state)).toContain('clone.sub');
		expect(put).not.toHaveBeenCalled();
		expect(publish).not.toHaveBeenCalled();
		expect(account).not.toHaveBeenCalled();
		expect(await clients.pub.getBlockNumber()).toBe(head);
		expect(await clients.pub.getTransactionCount({ address: clients.wallet.account.address })).toBe(
			nonce,
		);
	}, 120_000);

	it('recordingClient notes a raw send as unattributed and still forwards it', async () => {
		const request = jest.fn(async () => '0xabc');
		const inner = {
			chain:
				fork?.client.chain ??
				viem.defineChain({
					id: CHAIN_ID,
					name: 'x',
					nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
					rpcUrls: { default: { http: [] } },
				}),
			request,
		} as any;
		const txs: CapturedTx[] = [];
		const unattributed: string[] = [];
		const client = recordingClient({ client: inner, step: () => 'invoke.raw', txs, unattributed });

		const res = await client.request({ method: 'eth_sendRawTransaction', params: ['0x01'] } as any);

		expect(res).toBe('0xabc');
		expect(unattributed).toEqual(['eth_sendRawTransaction in invoke.raw']);
		expect(txs).toEqual([]);
		expect(request).toHaveBeenCalledWith({ method: 'eth_sendRawTransaction', params: ['0x01'] });
	});

	it('a send that fails once and then goes through is captured once', async () => {
		fork = await forkAt(live.url, { chainId: CHAIN_ID, block: await clients.pub.getBlockNumber() });
		const node = fork.client;
		await node.impersonateAccount({ address: SAFE });
		await node.setBalance({ address: SAFE, value: viem.parseEther('1') });
		let sends = 0;
		const inner = {
			chain: node.chain,
			request: async (args: { method: string; params?: unknown }) => {
				if (args.method === 'eth_sendTransaction' && ++sends === 1) throw new Error('node said no');
				return node.request(args as any);
			},
		} as any;
		const txs: CapturedTx[] = [];
		const wrapped = recordingClient({
			client: inner,
			step: () => 'invoke.retried',
			txs,
			unattributed: [],
		});

		await broadcastTransaction(
			{
				signer: { wallet: wrapped, address: SAFE },
				provider: wrapped,
				policy: { retries: 1, minTimeout: 1, factor: 1, sealTimeout: 5_000 },
			},
			{ to: OTHER, data: '0x1234' },
		);

		expect(sends).toBe(2);
		expect(txs).toEqual([
			{
				step: 'invoke.retried',
				from: SAFE,
				to: OTHER,
				data: '0x1234',
				value: 0n,
				hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
			},
		]);
	}, 60_000);
});
