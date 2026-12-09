import _ from 'lodash';
import * as viem from 'viem';
import {
	addOutputsToContext,
	CannonSigner,
	ChainBuilderRuntime,
	ChainDefinition,
	createInitialContext,
	DeploymentInfo,
	getOutputs,
	RawChainDefinition,
} from '@usecannon/builder';
import fixture from './plan/__fixtures__/PlanFixture.json';
import { spawnAnvil } from './plan/__fixtures__/anvil';
import {
	buildFixtureRecord,
	FIXTURE_ACCOUNT,
	fixtureClients,
	fixtureStorage,
} from './plan/__fixtures__/record';
import { importStep } from './import-step';

const CHAIN_ID = 13370;
const OWNER = viem.getAddress('0x0000000000000000000000000000000000000b0b');
const abi = fixture.abi as viem.Abi;

const baseDef: RawChainDefinition = {
	name: 'import-step',
	version: '1.0.0',
	deploy: { fixture: { artifact: 'PlanFixture', args: [OWNER] } },
};
const setValue = (v: string) => ({
	target: ['fixture'] as [string],
	func: 'setValue',
	args: [v],
});

describe('importStep', () => {
	let node: Awaited<ReturnType<typeof spawnAnvil>>;
	let storage: ReturnType<typeof fixtureStorage>;
	let record: DeploymentInfo;
	let address: viem.Address;
	let clients: ReturnType<typeof fixtureClients>;

	beforeAll(async () => {
		node = await spawnAnvil({ chainId: CHAIN_ID });
		storage = fixtureStorage();
		clients = fixtureClients(node.url, CHAIN_ID);
	}, 60000);

	afterAll(async () => {
		await node?.stop();
	});

	/** a fresh record of `rawDef`: the build runs against the node, the record is read back as a reader loads it */
	async function built(rawDef: RawChainDefinition) {
		const b = await buildFixtureRecord(node.url, rawDef, storage);
		address = b.addresses.fixture;
		return b.record;
	}

	function makeRuntime(): ChainBuilderRuntime {
		const signer: CannonSigner = { wallet: clients.wallet, address: FIXTURE_ACCOUNT.address };
		return new ChainBuilderRuntime(
			{
				provider: clients.pub,
				chainId: CHAIN_ID,
				snapshots: false,
				allowPartialDeploy: false,
				getSigner: async () => signer,
				getDefaultSigner: async () => signer,
				getArtifact: async (name) => {
					if (name !== fixture.contractName) throw new Error(`no fixture artifact ${name}`);
					return { ...fixture, abi, bytecode: fixture.bytecode as viem.Hex };
				},
			},
			storage.registry,
			{ [storage.scheme]: storage.loader },
			storage.scheme,
		);
	}

	/** the runtime the CLI builds for `alter`: misc of the record restored */
	async function restored(info: DeploymentInfo) {
		const runtime = makeRuntime();
		await runtime.restoreMisc(info.miscUrl);
		return runtime;
	}

	async function send(func: string, args: unknown[]): Promise<viem.Hex> {
		const hash = await clients.wallet.writeContract({
			address,
			abi,
			functionName: func,
			args,
		} as never);
		const receipt = await clients.pub.waitForTransactionReceipt({ hash });
		expect(receipt.status).toBe('success');
		return hash;
	}

	const opts = { meta: {}, chainId: CHAIN_ID, fullPackageRef: 'import-step:1.0.0@main' };

	/** what `getState` of the definition answers for the step, over the record as it is */
	async function hashOf(info: DeploymentInfo, runtime: ChainBuilderRuntime, step: string) {
		const rawDef = new ChainDefinition(info.def);
		const ctx = await createInitialContext(rawDef, {}, CHAIN_ID, info.options);
		addOutputsToContext(ctx, await getOutputs(runtime, rawDef, info.state));
		const h = await rawDef.getState(step, runtime, ctx, false);
		return h ? h[0] : null;
	}

	it('importStep records an invoke that is not in the state, with its hash recomputed', async () => {
		record = await built(baseDef);
		record.def = { ...baseDef, invoke: { setValue: setValue('5') } };
		expect(record.state['invoke.setValue']).toBeUndefined();
		const hash = await send('setValue', [5n]);
		const runtime = await restored(record);

		await importStep(() => runtime, record, 'invoke.setValue', [hash], {
			...opts,
			populateMissing: false,
		});

		const step = record.state['invoke.setValue'];
		const txn = step.artifacts.txns!.setValue;
		expect(txn.hash).toBe(hash);
		expect(txn.signer).toBe(FIXTURE_ACCOUNT.address);
		expect(txn.deployedOn).toBe('invoke.setValue');
		expect(step.hash).toBe(await hashOf(record, runtime, 'invoke.setValue'));
		expect(step.hash).not.toBeNull();
	});

	it('importStep overwrites the artifacts of a step already in the state', async () => {
		record = await built({ ...baseDef, invoke: { setValue: setValue('5') } });
		const before = _.cloneDeep(record.state['invoke.setValue']);
		const hash = await send('setValue', [5n]);
		expect(before.artifacts.txns!.setValue.hash).not.toBe(hash);

		const runtime = await restored(record);
		await importStep(() => runtime, record, 'invoke.setValue', [hash], {
			...opts,
			populateMissing: false,
		});

		const after = record.state['invoke.setValue'];
		expect(after.artifacts.txns!.setValue.hash).toBe(hash);
		// only the artifacts are replaced: the hash of the step stays the one the build computed
		expect(after.hash).toBe(before.hash);
	});

	it('importStep builds its context from the record, so a step sees a step imported before it', async () => {
		// the second step reads `settings.delay`, a variable the first one defines from its own event
		const rawDef: RawChainDefinition = {
			...baseDef,
			invoke: {
				setDelay: {
					target: ['fixture'] as [string],
					func: 'setDelay',
					args: ['7'],
					var: { delay: { event: 'DelaySet', arg: 0 } },
				},
				setValue: setValue('<%= settings.delay %>'),
			},
		};
		record = await built(baseDef);
		record.def = rawDef;
		const h1 = await send('setDelay', [7n]);
		const h2 = await send('setValue', [7n]);
		const runtime = await restored(record);
		const o = { ...opts, populateMissing: false };

		await importStep(() => runtime, record, 'invoke.setDelay', [h1], o);
		await importStep(() => runtime, record, 'invoke.setValue', [h2], o);

		expect(record.state['invoke.setValue'].artifacts.txns!.setValue.hash).toBe(h2);
		expect(record.state['invoke.setValue'].hash).toBe(
			await hashOf(record, runtime, 'invoke.setValue'),
		);
	});

	it('importStep calls runtimeFor for every importExisting', async () => {
		record = await built(baseDef);
		record.def = { ...baseDef, invoke: { setValue: setValue('5') } };
		const hash = await send('setValue', [5n]);
		const made: ChainBuilderRuntime[] = [];
		const factory = jest.fn(() => {
			const runtime = makeRuntime();
			made.push(runtime);
			return runtime;
		});

		await importStep(factory, record, 'invoke.setValue', [hash], {
			...opts,
			populateMissing: false,
		});

		// a step missing from the state asks the builder for its outputs and for the step twice, and for its hash
		expect(factory.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(new Set(made).size).toBe(factory.mock.calls.length);
		expect(record.state['invoke.setValue'].artifacts.txns!.setValue.hash).toBe(hash);
	});

	it('importStep records a step absent from def and state with a SKIP hash when populateMissing is set', async () => {
		record = await built(baseDef);
		// the transaction emits an event, which an empty abi does not decode
		const hash = await send('setDelay', [7n]);
		const runtime = await restored(record);

		await importStep(() => runtime, record, 'invoke.ghost', [hash], {
			...opts,
			populateMissing: true,
		});

		const step = record.state['invoke.ghost'];
		expect(step.hash).toBe('SKIP');
		// the target and the empty abi come from the receipt: the transaction went to the fixture
		const txn = step.artifacts.txns!.ghost;
		expect(txn.hash).toBe(hash);
		expect(txn.events).toEqual({});
		expect(txn.signer).toBe(FIXTURE_ACCOUNT.address);
		expect(txn.deployedOn).toBe('invoke.ghost');
	});

	it('importStep refuses an operation whose action cannot import', async () => {
		record = await built(baseDef);
		const runtime = await restored(record);

		await expect(
			importStep(() => runtime, record, 'var.x', [], { ...opts, populateMissing: false }),
		).rejects.toThrow(
			'The given operation var.x does not support import. Consider using mark-complete, mark-incomplete',
		);
	});
});
