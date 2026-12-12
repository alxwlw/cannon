import path from 'node:path';
import _ from 'lodash';
import * as viem from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import {
	build,
	CannonLoader,
	CannonRegistry,
	CannonSigner,
	ChainBuilderRuntime,
	ChainDefinition,
	ContractArtifact,
	createInitialContext,
	CannonStorage,
	DeploymentInfo,
	getContentUrl,
	IPFSLoader,
	InMemoryRegistry,
	RawChainDefinition,
} from '@usecannon/builder';
import { CliLoader } from '../../../loader';
import { LocalRegistry } from '../../../registry';
import { forkAt } from '../fork';
import { createChainReader } from '../read';
import { PlanSources } from '../sources';
import fixture from './PlanFixture.json';
import flowFixture from './SafeFlowFixture.json';

// Test-only. anvil's public test mnemonic: its first account is funded on every local anvil. Production code of
// `cannon plan` never signs; only these fixtures do, to build a record and to change chain state under a test.
export const FIXTURE_ACCOUNT = mnemonicToAccount(
	'test test test test test test test test test test test junk',
);

/**
 * An in-memory blob store whose URLs are the `ipfs://` content ids an IPFS node would return. The builder's
 * `InMemoryLoader` returns `mem://` URLs, and `clone` refuses those: it checks the misc URL it computes with
 * `getContentUrl` against the URL the store returns.
 */
export class ContentLoader implements CannonLoader {
	private readonly blobs = new Map<string, string>();

	getLabel() {
		return 'fixture memory';
	}

	async read(url: string) {
		const blob = this.blobs.get(url);
		return blob === undefined ? null : JSON.parse(blob);
	}

	async put(misc: unknown) {
		const url = await getContentUrl(misc);
		if (url) this.blobs.set(url, JSON.stringify(misc));
		return url;
	}
}

/** Registry and blob store shared by several builds, so one fixture package can `pull` or `clone` another. */
export interface FixtureStorage {
	registry: CannonRegistry;
	loader: CannonLoader;
	/** the loader scheme the blobs are stored under, and the default one of the build */
	scheme: string;
}

export function fixtureStorage(): FixtureStorage & {
	registry: InMemoryRegistry;
	loader: ContentLoader;
} {
	return { registry: new InMemoryRegistry(), loader: new ContentLoader(), scheme: 'ipfs' };
}

/**
 * Storage in a cannon directory, the one the CLI settings read: the local registry and the CLI's own `ipfs` loader,
 * which keeps every blob it puts in `<cannonDirectory>/ipfs_cache` and answers reads from there (as `cannon build`
 * writes and `getMainLoader` reads, `loader.ts:238`). Nothing here touches the network: the remote loader behind it is
 * never reached while the cache holds the blob.
 */
export function localFixtureStorage(cannonDirectory: string): FixtureStorage {
	return {
		registry: new LocalRegistry(cannonDirectory),
		loader: new CliLoader({
			readIpfs: undefined,
			writeIpfs: undefined,
			repoLoader: new IPFSLoader('http://127.0.0.1:1'),
			fileCacheDir: path.join(cannonDirectory, 'ipfs_cache'),
		}),
		scheme: 'ipfs',
	};
}

/**
 * The sources `plan()` reads: the node at `rpcUrl`, on `opts.block` when given, the fixture storage, a fork of the node
 * at that block B, and the `PlanFixture` artifact as the only artifact.
 */
export async function fixtureSources(
	rpcUrl: string,
	storage: FixtureStorage = fixtureStorage(),
	opts: { block?: bigint } = {},
): Promise<PlanSources> {
	const chain = await createChainReader(rpcUrl, opts);
	return {
		chain,
		storage: new CannonStorage(
			storage.registry,
			{ [storage.scheme]: storage.loader },
			storage.scheme,
		),
		fork: () => forkAt(rpcUrl, { chainId: chain.chainId, block: chain.blockNumber }),
		async artifact(name) {
			return artifactOf(name);
		},
	};
}

/**
 * A public and a wallet client on the test account. Receipt waits poll every 50 ms: viem leaves the last poll's
 * timer running after a receipt resolves, and at the 4 s default that timer keeps a jest worker alive past teardown.
 */
export function fixtureClients(
	rpcUrl: string,
	chainId: number,
): {
	chain: viem.Chain;
	pub: viem.PublicClient<viem.Transport, viem.Chain>;
	wallet: viem.WalletClient<viem.Transport, viem.Chain, viem.HDAccount>;
} {
	const chain = viem.defineChain({
		id: chainId,
		name: 'local',
		nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
		rpcUrls: { default: { http: [rpcUrl] } },
	});
	const transport = viem.http(rpcUrl);
	return {
		chain,
		// no head cache: a receipt wait can cache the pre-mining head, and the next getBlockNumber() would return it
		pub: viem.createPublicClient({ chain, transport, pollingInterval: 50, cacheTime: 0 }),
		wallet: viem.createWalletClient({
			account: FIXTURE_ACCOUNT,
			chain,
			transport,
			pollingInterval: 50,
		}),
	};
}

const asArtifact = (f: typeof fixture): ContractArtifact => ({
	...f,
	abi: f.abi as viem.Abi,
	bytecode: f.bytecode as viem.Hex,
});

// by contract name: the fixture contracts of the plan tests and of the Safe flow tests
const artifacts: Record<string, ContractArtifact> = {
	PlanFixture: asArtifact(fixture),
	SafeFlowFixture: asArtifact(flowFixture as typeof fixture),
};

function artifactOf(name: string): ContractArtifact {
	// `File.sol:Name` is the contract `Name`
	const found = artifacts[name.replace(/^.*\.sol:/, '')];
	if (!found) throw new Error(`no fixture artifact ${name}`);
	return found;
}

/**
 * Builds `rawDef` with the builder's own `build()` against the node at `rpcUrl`, the way `cannon build` does:
 * misc stored through the runtime, the record put in the blob store and published under `name:version@preset`.
 *
 * With `opts.recordDef` the build still follows `rawDef`, but the record is the one of a partial build: its `def` is
 * `recordDef` and its status `partial`. The runtime is asked for the artifact of every `deploy` of `recordDef` before
 * the misc is stored, as a partial build does when `getState` skips a `deploy` step.
 */
export async function buildFixtureRecord(
	rpcUrl: string,
	rawDef: RawChainDefinition,
	storage: FixtureStorage = fixtureStorage(),
	opts: { recordDef?: RawChainDefinition } = {},
): Promise<{
	record: DeploymentInfo;
	readBlob: (url: string) => Promise<any>;
	addresses: Record<string, viem.Address>;
	url: string;
}> {
	const chainId = await viem.createPublicClient({ transport: viem.http(rpcUrl) }).getChainId();
	const { pub: provider, wallet } = fixtureClients(rpcUrl, chainId);
	const signer: CannonSigner = { wallet, address: FIXTURE_ACCOUNT.address };

	const runtime = new ChainBuilderRuntime(
		{
			provider,
			chainId,
			snapshots: false,
			allowPartialDeploy: false,
			async getSigner(addr) {
				if (!viem.isAddressEqual(addr, signer.address))
					throw new Error(`no test signer for ${addr}`);
				return signer;
			},
			getDefaultSigner: async () => signer,
			async getArtifact(name) {
				return _.cloneDeep(artifactOf(name));
			},
		},
		storage.registry,
		{ [storage.scheme]: storage.loader },
		storage.scheme,
	);

	const def = new ChainDefinition(rawDef);
	const state = await build(runtime, def, {}, await createInitialContext(def, {}, chainId, {}));
	// the settings of the `var` steps, to resolve a templated artifact name the way the builder does
	const settings = Object.assign({}, ...Object.values(opts.recordDef?.var ?? {}));
	for (const d of Object.values(opts.recordDef?.deploy ?? {}))
		await runtime.getArtifact!(_.template(d.artifact)({ settings }));
	const miscUrl = await runtime.recordMisc();
	if (!miscUrl) throw new Error('fixture misc was not stored');

	const url = await runtime.putDeploy({
		generator: 'cannon plan-fixture',
		timestamp: Math.floor(Date.now() / 1000),
		def: opts.recordDef ?? rawDef,
		options: {},
		status: opts.recordDef ? 'partial' : 'complete',
		state,
		meta: {},
		miscUrl,
		chainId,
	});
	if (!url) throw new Error('fixture record was not stored');
	await storage.registry.publish(
		[`${rawDef.name}:${rawDef.version}@${rawDef.preset ?? 'main'}`],
		chainId,
		url,
		'',
	);
	// the record as a reader loads it: stored as JSON, so event arguments are decimal strings, not the bigints of
	// the in-memory state `build()` returned
	const record: DeploymentInfo | null = await runtime.readBlob(url);
	if (!record) throw new Error('fixture record cannot be read back');

	const addresses: Record<string, viem.Address> = {};
	for (const step of Object.values(state)) {
		for (const [name, c] of Object.entries(step.artifacts.contracts ?? {}))
			addresses[name] = c.address;
	}
	return { record, readBlob: (u: string) => runtime.readBlob(u), addresses, url };
}
