import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import toml from '@iarna/toml';
import _ from 'lodash';
import type * as viem from 'viem';
import {
	addOutputsToContext,
	CannonSigner,
	ChainBuilderRuntime,
	ChainDefinition,
	createInitialContext,
	getOutputs,
} from '@usecannon/builder';
import type { DeploymentInfo, RawChainDefinition } from '@usecannon/builder';
import {
	buildFixtureRecord,
	FIXTURE_ACCOUNT,
	fixtureClients,
	fixtureSources,
	fixtureStorage,
} from '../../plan/__fixtures__/record';
import { execBatch } from '../../plan/__fixtures__/safe';
import { plan } from '../../plan';
import type { SafeBatchStage } from '../../plan/safe/types';
import type { PlanReport } from '../../plan/types';
import { importSafe } from '../index';
import { flowDef, startFlow } from './flow';

export const CHAIN_ID = 13370;

/**
 * Test-only. A node with a Safe and a timelock, the record of a partial build of `flowDef` on it (the steps are in
 * `def`, only `deploy.flow` has a state), and the way a test plans, executes and imports.
 */
export async function openFlow(
	name: string,
	extra?: (a: { safe: viem.Address; timelock: viem.Address }) => Record<string, any>,
) {
	const { live, safe, timelock, owners } = await startFlow(CHAIN_ID);
	const eoa = FIXTURE_ACCOUNT.address;
	const def = flowDef({
		name,
		safe,
		timelock,
		eoa,
		extra: extra?.({ safe, timelock }) as Partial<RawChainDefinition> | undefined,
	});
	let tmp: string | undefined;
	let built: Awaited<ReturnType<typeof buildFixtureRecord>>;
	let cannonfile: string;
	const storage = fixtureStorage();
	try {
		// the build runs over the deploy of the flow and the `var` steps alone, as the record of a build that stopped before the rest
		built = await buildFixtureRecord(
			live.url,
			{
				name,
				version: '1.0.0',
				...(def.var && { var: def.var }),
				deploy: { flow: def.deploy!.flow },
			},
			storage,
			{ recordDef: def },
		);
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-import-safe-'));
		cannonfile = path.join(tmp, 'cannonfile.toml');
		await fs.writeFile(cannonfile, toml.stringify(def as never));
	} catch (err) {
		// the caller never gets `close`: the node would keep the test run alive
		if (tmp) await fs.rm(tmp, { recursive: true, force: true });
		await live.stop();
		throw err;
	}
	const clients = fixtureClients(live.url, CHAIN_ID);

	/**
	 * A runtime over the node and the storage of the record; its misc is the record's, `importSafe` restores it. Its
	 * client is its own: viem caches `getBlockNumber` for 50 ms, and a run that reads the head right after an earlier
	 * run of the same client would not see the block of a transaction sent in between.
	 */
	const makeRuntime = () => {
		const own = fixtureClients(live.url, CHAIN_ID);
		const signer: CannonSigner = { wallet: own.wallet, address: FIXTURE_ACCOUNT.address };
		return new ChainBuilderRuntime(
			{
				provider: own.pub,
				chainId: CHAIN_ID,
				snapshots: false,
				allowPartialDeploy: false,
				getSigner: async () => signer,
				getDefaultSigner: async () => signer,
			},
			storage.registry,
			{ [storage.scheme]: storage.loader },
			storage.scheme,
		);
	};

	return {
		live,
		safe,
		timelock,
		owners,
		def,
		record: built.record,
		clients,
		makeRuntime,
		/** `cannon plan --safe --timelock` over the record, as it stands now */
		async planNow(): Promise<PlanReport> {
			return plan(
				{
					packageRef: `${name}:1.0.0`,
					bytecode: true,
					cannonfile,
					safe,
					timelock,
				},
				await fixtureSources(live.url, storage),
			);
		},
		/** signs the batch by two owners and executes it */
		exec: (batch: SafeBatchStage) => execBatch(live.url, CHAIN_ID, safe, batch, owners.slice(0, 2)),
		/** `importSafe` of `file` over `info` (a copy of the record by default) */
		importNow: (file: PlanReport, info: DeploymentInfo = _.cloneDeep(built.record)) =>
			importSafe({
				runtime: makeRuntime(),
				deployInfo: info,
				plan: file,
				chainId: CHAIN_ID,
				packageRef: file.package,
				meta: {},
			}),
		/** what `getState` of the definition answers for the step, over the record as it is */
		async hashOf(info: DeploymentInfo, step: string) {
			const runtime = makeRuntime();
			await runtime.restoreMisc(info.miscUrl);
			const d = new ChainDefinition(info.def);
			const ctx = await createInitialContext(d, {}, CHAIN_ID, info.options);
			addOutputsToContext(ctx, await getOutputs(runtime, d, info.state));
			const h = await d.getState(step, runtime, ctx, false);
			return h ? h[0] : null;
		},
		async close() {
			await fs.rm(tmp!, { recursive: true, force: true });
			await live.stop();
		},
	};
}

export type Flow = Awaited<ReturnType<typeof openFlow>>;

export const batchAt = (file: PlanReport, i: number) => file.safe!.stages[i] as SafeBatchStage;
