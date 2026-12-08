import _ from 'lodash';
import * as viem from 'viem';
import {
	build,
	CannonSigner,
	CannonStorage,
	ChainBuilderRuntime,
	ChainDefinition,
	ContractArtifact,
	createInitialContext,
	DeploymentInfo,
	DeploymentState,
	FallbackRegistry,
	InMemoryRegistry,
	impersonateSigner,
} from '@usecannon/builder';
import { configureDryRunSigners } from '../../../util/build';
import type { Fork } from '../fork';
import { memoryLayer, trackSkipped } from '../synth';
import type { CallLog, CapturedTx } from './types';

export interface Capture {
	/** every eth_sendTransaction the build made on the fork, in send order */
	txs: CapturedTx[];
	/** steps that did not run on the fork, with the error (same rule as synthesizeRecord) */
	failed: ReadonlyMap<string, string>;
	/** sending requests the capture cannot attribute (eth_sendRawTransaction), as `<method> in <step>` */
	unattributed: string[];
	/** the state the build left on the fork */
	state: DeploymentState;
}

/** The (address, topic0) of each log, in receipt order; topic0 is null for an anonymous event without topics. */
export function callLogs(
	logs: readonly { address: string; topics: readonly viem.Hex[] }[],
): CallLog[] {
	return logs.map((l) => ({ address: viem.getAddress(l.address), topic0: l.topics[0] ?? null }));
}

/**
 * A client over `a.client` whose requests are forwarded unchanged and whose sends are recorded: every
 * eth_sendTransaction into `txs`, every eth_sendRawTransaction (which has no readable sender) into `unattributed`.
 */
export function recordingClient(a: {
	client: Fork['client'];
	step: () => string;
	txs: CapturedTx[];
	unattributed: string[];
}): Fork['client'] {
	return viem
		.createTestClient({
			mode: 'anvil',
			chain: a.client.chain,
			transport: viem.custom({
				async request({ method, params }: { method: string; params?: unknown }) {
					const step = a.step();
					if (method === 'eth_sendRawTransaction') a.unattributed.push(`${method} in ${step}`);
					const res = await a.client.request({ method, params } as any);
					// recorded once the node took it: the builder retries a failed send as it was, and a send that failed
					// once and then went through is one call, not two (the step is read before the await)
					if (method === 'eth_sendTransaction') {
						const p = (params as any[])[0];
						a.txs.push({
							step,
							from: viem.getAddress(p.from),
							to: p.to ? viem.getAddress(p.to) : null,
							value: p.value ? BigInt(p.value) : 0n,
							data: p.data ?? p.input ?? '0x',
							hash: res as viem.Hex,
						});
					}
					return res;
				},
			}),
			pollingInterval: 50,
		})
		.extend(viem.publicActions)
		.extend(viem.walletActions) as Fork['client'];
}

/**
 * Runs the cannonfile over the record on the fork, with the builder's own `build()`, and captures every transaction it
 * sends, in send order, with the root step that sent it. Nothing is written outside memory and nothing is sent to the
 * live chain: the blob store and the registry are memory over the given ones, and every signer is an impersonated
 * account of the fork. All signers' wallets go through one wrapper of the fork's transport, so a send that bypasses
 * `runtime.sendTransaction` (CREATE2 factory, onchain store) is seen too.
 */
export async function captureBuild(a: {
	record: DeploymentInfo;
	def: ChainDefinition;
	chainId: number;
	fork: Fork;
	storage: CannonStorage;
	getArtifact: (name: string) => Promise<ContractArtifact>;
	/** the default signer of the build: the address of --safe */
	defaultSigner: viem.Address;
}): Promise<Capture> {
	const txs: CapturedTx[] = [];
	const unattributed: string[] = [];
	const live: { runtime?: ChainBuilderRuntime } = {};

	const client = recordingClient({
		client: a.fork.client,
		step: () => live.runtime?.currentStep ?? '<none>',
		txs,
		unattributed,
	});

	const dry = configureDryRunSigners(client, undefined);
	const getDefaultSigner = async (): Promise<CannonSigner> => {
		return impersonateSigner(client, a.defaultSigner);
	};

	const blobs = new Map<string, string>();
	const loaders = _.mapValues(a.storage.loaders, (l) => memoryLayer(l, blobs));
	const registry = new FallbackRegistry([new InMemoryRegistry(), a.storage.registry]);

	const runtime = new ChainBuilderRuntime(
		{
			provider: client,
			chainId: a.chainId,
			getArtifact: a.getArtifact,
			getSigner: dry.getSigner,
			getDefaultSigner,
			snapshots: false,
			allowPartialDeploy: true,
		},
		registry,
		loaders,
		a.storage.defaultLoaderScheme,
	);
	live.runtime = runtime;
	const failed = trackSkipped(runtime);

	await runtime.restoreMisc(a.record.miscUrl);
	const state = await build(
		runtime,
		a.def,
		// a copy: build() clones the state it is given today (builder.ts), and this keeps the record as it was read
		// should the builder ever stop doing so
		_.cloneDeep(a.record.state),
		await createInitialContext(a.def, a.record.meta, a.chainId, a.record.options, a.defaultSigner),
	);

	for (const tx of txs) {
		const receipt = await a.fork.client.getTransactionReceipt({ hash: tx.hash! });
		tx.logs = callLogs(receipt.logs);
	}

	return { txs, failed, unattributed, state };
}
