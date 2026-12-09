import _ from 'lodash';
import * as viem from 'viem';
import type { ChainBuilderRuntime, DeploymentInfo } from '@usecannon/builder';
import { FIXTURE_ACCOUNT } from '../plan/__fixtures__/record';
import type { SafeCallRow, TimelockStage } from '../plan/safe/types';
import type { PlanReport } from '../plan/types';
import * as stepModule from '../import-step';
import { ImportSafeError, importSafe } from './index';
import { batchAt, Flow, openFlow } from './__fixtures__/setup';

const txnOf = (info: DeploymentInfo, step: string, name: string) =>
	info.state[step].artifacts.txns![name];

describe('importSafe: the steps of Safe batches and of a timelock operation', () => {
	let flow: Flow;
	let file: PlanReport;
	let batchReceipt: viem.TransactionReceipt;
	let imported: DeploymentInfo;

	beforeAll(async () => {
		flow = await openFlow('import-safe-flow');
		file = await flow.planNow();
	}, 240_000);

	afterAll(async () => {
		await flow?.close();
	}, 60_000);

	it('an unexecuted batch is named and imports nothing', async () => {
		const info = _.cloneDeep(flow.record);
		const result = await flow.importNow(file, info);
		expect(result.imported).toEqual([]);
		expect(result.errors).toEqual([]);
		expect(result.lines).toContain(
			`not executed: batch ${batchAt(file, 0).safeTxHash} (Safe ${flow.safe}, nonce 0)`,
		);
		expect(info.state).toEqual(flow.record.state);
	}, 120_000);

	it('each step of a batch gets only the events of its own call', async () => {
		batchReceipt = await flow.exec(batchAt(file, 0));
		expect(batchReceipt.status).toBe('success');
		imported = _.cloneDeep(flow.record);
		const result = await flow.importNow(file, imported);
		expect(result.errors).toEqual([]);
		expect(txnOf(imported, 'invoke.bySafe', 'bySafe').events).toEqual({
			SetBySafe: [{ name: 'SetBySafe', args: [11n] }],
		});
		expect(txnOf(imported, 'invoke.bySafeAgain', 'bySafeAgain').events).toEqual({
			SetBySafe: [{ name: 'SetBySafe', args: [12n] }],
		});
	}, 120_000);

	it('the steps of a batch are signed by the Safe and carry the execution hash', async () => {
		for (const [step, name] of [
			['invoke.bySafe', 'bySafe'],
			['invoke.bySafeAgain', 'bySafeAgain'],
		]) {
			const txn = txnOf(imported, step, name);
			expect(txn.signer).toBe(flow.safe);
			expect(txn.hash).toBe(batchReceipt.transactionHash);
			expect(imported.state[step].hash).toBe(await flow.hashOf(imported, step));
			expect(imported.state[step].hash).not.toBeNull();
		}
	}, 120_000);

	it("a timelock operation's steps come from the execute transaction", async () => {
		const op = file.safe!.stages[1] as TimelockStage;
		expect(op.kind).toBe('timelock');
		await flow.exec(op.schedule!);
		await flow.clients.pub.request({ method: 'evm_increaseTime', params: [3600] } as never);
		await flow.clients.pub.request({ method: 'evm_mine', params: [] } as never);
		const executed = await flow.exec(op.execute as never);
		expect(executed.status).toBe('success');

		const info = _.cloneDeep(flow.record);
		const result = await flow.importNow(file, info);
		expect(result.errors).toEqual([]);
		const txn = txnOf(info, 'invoke.byOwner', 'byOwner');
		expect(txn.events).toEqual({ SetByOwner: [{ name: 'SetByOwner', args: [22n] }] });
		expect(txn.signer).toBe(flow.timelock);
		expect(txn.hash).toBe(executed.transactionHash);
		expect(result.lines).toContainEqual(expect.stringContaining('executed: the schedule batch'));
		expect(result.lines).toContainEqual(expect.stringContaining('executed: the execute batch'));
		expect(result.imported).toEqual([
			`imported: batch ${batchAt(file, 0).safeTxHash} (Safe ${flow.safe}, nonce 0): invoke.bySafe, invoke.bySafeAgain`,
			`imported: timelock operation ${op.id}: invoke.byOwner`,
		]);
	}, 120_000);

	it('a plan.json without logs imports the operation and fails the batch', async () => {
		const bad = _.cloneDeep(file);
		for (const call of batchAt(bad, 0).calls) delete call.logs;
		for (const call of (bad.safe!.stages[1] as TimelockStage).calls) delete call.logs;
		const info = _.cloneDeep(flow.record);
		const result = await flow.importNow(bad, info);
		expect(result.errors).toEqual([
			`plan.json has no logs for call 0 of batch ${batchAt(file, 0).safeTxHash}: it was written by a cannon without import-safe; run cannon plan again`,
		]);
		expect(result.imported).toEqual([
			`imported: timelock operation ${(file.safe!.stages[1] as TimelockStage).id}: invoke.byOwner`,
		]);
		expect(info.state['invoke.byOwner']).toBeDefined();
		expect(info.state['invoke.bySafe']).toBeUndefined();
	}, 120_000);

	it('a second import of the same plan.json leaves the steps as they were', async () => {
		const first = _.cloneDeep(flow.record);
		await flow.importNow(file, first);
		const second = _.cloneDeep(flow.record);
		await flow.importNow(file, second);
		expect(Object.keys(first.state).sort()).toEqual(
			['deploy.flow', 'invoke.bySafe', 'invoke.bySafeAgain', 'invoke.byOwner'].sort(),
		);
		expect(second.state).toEqual(first.state);
		await flow.importNow(file, first);
		expect(first.state).toEqual(second.state);
	}, 120_000);
});

describe('importSafe: a deploy through create2 in a batch', () => {
	let flow: Flow;
	let file: PlanReport;
	let receipt: viem.TransactionReceipt;
	let call: SafeCallRow;

	beforeAll(async () => {
		// the child is a PlanFixture that the Safe deploys through the create2 factory, in the batch of the flow
		flow = await openFlow('import-safe-create2', ({ safe }) => ({
			deploy: {
				child: {
					artifact: 'PlanFixture',
					args: [safe],
					create2: true,
					from: safe,
					depends: ['deploy.flow'],
				},
			},
		}));
		file = await flow.planNow();
		receipt = await flow.exec(batchAt(file, 0));
		call = batchAt(file, 0).calls.find((c) => c.step === 'deploy.child')!;
	}, 240_000);

	afterAll(async () => {
		await flow?.close();
	}, 60_000);

	it('a deploy through create2 in a batch takes its address from the factory call', async () => {
		expect(receipt.status).toBe('success');
		const info = _.cloneDeep(flow.record);
		const result = await flow.importNow(file, info);
		expect(result.errors).toEqual([]);
		const address = viem.getContractAddress({
			opcode: 'CREATE2',
			from: call.to as viem.Address,
			salt: viem.slice(call.data as viem.Hex, 0, 32),
			bytecode: viem.slice(call.data as viem.Hex, 32),
		});
		const child = info.state['deploy.child'].artifacts.contracts!.child;
		expect(child.address).toBe(address);
		expect(child.deployTxnHash).toBe(receipt.transactionHash);
		expect(await flow.clients.pub.getCode({ address })).not.toBe('0x');
	}, 120_000);

	it("an artifact that the record's misc data lacks fails its batch", async () => {
		const info = _.cloneDeep(flow.record);
		info.miscUrl = '';
		const result = await flow.importNow(file, info);
		expect(result.errors).toEqual([
			"the artifact PlanFixture of step deploy.child is not in the record's misc data",
		]);
		expect(result.imported).toEqual([]);
		expect(info.state).toEqual(flow.record.state);
	}, 120_000);

	it('a create2 address without code fails its batch', async () => {
		const address = viem.getContractAddress({
			opcode: 'CREATE2',
			from: call.to as viem.Address,
			salt: viem.slice(call.data as viem.Hex, 0, 32),
			bytecode: viem.slice(call.data as viem.Hex, 32),
		});
		const { pub } = flow.clients;
		const snapshot = await pub.request({ method: 'evm_snapshot' } as never);
		try {
			await pub.request({ method: 'anvil_setCode', params: [address, '0x'] } as never);
			const info = _.cloneDeep(flow.record);
			const result = await flow.importNow(file, info);
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0]).toBe(
				`no code at ${address}, the create2 address of step deploy.child in batch ${batchAt(file, 0).safeTxHash}`,
			);
			expect(result.imported).toEqual([]);
			expect(info.state).toEqual(flow.record.state);
		} finally {
			await pub.request({ method: 'evm_revert', params: [snapshot] } as never);
		}
	}, 120_000);
});

describe('importSafe: a create2 artifact that is a template', () => {
	let flow: Flow;
	let file: PlanReport;

	beforeAll(async () => {
		flow = await openFlow('import-safe-template', ({ safe }) => ({
			var: { dir: { dir: 'contracts/PlanFixture' } },
			deploy: {
				child: {
					artifact: '<%= settings.dir %>.sol:PlanFixture',
					args: [safe],
					create2: true,
					from: safe,
					depends: ['deploy.flow'],
				},
			},
		}));
		file = await flow.planNow();
		await flow.exec(batchAt(file, 0));
	}, 240_000);

	afterAll(async () => {
		await flow?.close();
	}, 60_000);

	it('a templated artifact is not looked up in the misc data and the deploy imports', async () => {
		const info = _.cloneDeep(flow.record);
		const result = await flow.importNow(file, info);
		expect(result.errors).toEqual([]);
		expect(info.state['deploy.child'].artifacts.contracts!.child.address).toMatch(
			/^0x[0-9a-fA-F]{40}$/,
		);
	}, 120_000);
});

describe('importSafe: units that cannot be imported', () => {
	let flow: Flow;
	let file: PlanReport;
	const hashN = () => batchAt(file, 0).safeTxHash;

	beforeAll(async () => {
		// bySafe, bySafeAgain | mid by the EOA (a signer stage) | bySafeThird: two batches of the Safe with a stage between
		flow = await openFlow('import-safe-errors', ({ safe }) => ({
			var: { flags: { enabled: 'yes' } },
			invoke: {
				mid: {
					target: ['flow'],
					func: 'setAfter',
					args: ['1'],
					from: FIXTURE_ACCOUNT.address,
					depends: ['invoke.bySafeAgain'],
				},
				bySafeThird: {
					target: ['flow'],
					func: 'setBySafe',
					args: ['13'],
					from: safe,
					depends: ['invoke.mid'],
				},
				byOwner: { depends: ['invoke.bySafeThird'] },
			},
		}));
		file = await flow.planNow();
		expect(file.safe!.stages.map((s) => s.kind)).toEqual([
			'batch',
			'signer',
			'batch',
			'timelock',
			'signer',
		]);
		await flow.exec(batchAt(file, 0));
		await flow.exec(batchAt(file, 2));
	}, 240_000);

	afterAll(async () => {
		await flow?.close();
	}, 60_000);

	const withStep = (step: string) => {
		const bad = _.cloneDeep(file);
		batchAt(bad, 0).calls[0].step = step;
		return bad;
	};

	it("a step that the record's definition lacks is an error for its batch", async () => {
		const info = _.cloneDeep(flow.record);
		const result = await flow.importNow(withStep('invoke.ghost'), info);
		expect(result.errors).toEqual([
			`step invoke.ghost of batch ${hashN()} is not in the record's definition`,
		]);
		// the later batch of the same Safe is not imported either
		expect(result.imported).toEqual([]);
		expect(info.state).toEqual(flow.record.state);
	}, 120_000);

	it('a step of another kind is an error for its batch', async () => {
		const result = await flow.importNow(withStep('var.flags'));
		expect(result.errors).toContain(
			`step var.flags of batch ${hashN()} is a var step: import-safe imports deploy and invoke steps`,
		);
	}, 120_000);

	it('a log mismatch fails its batch and skips the next batch of the same Safe', async () => {
		const bad = _.cloneDeep(file);
		batchAt(bad, 0).calls[0].logs![0].topic0 = `0x${'ab'.repeat(32)}`;
		const info = _.cloneDeep(flow.record);
		const result = await flow.importNow(bad, info);
		expect(result.errors).toEqual([expect.stringContaining('differ from the plan')]);
		expect(result.lines).toContain(
			`skipped: batch ${batchAt(file, 2).safeTxHash} (Safe ${flow.safe}, nonce ${batchAt(file, 2).nonce}) follows batch ${hashN()} that was not imported`,
		);
		expect(result.imported).toEqual([]);
		expect(info.state).toEqual(flow.record.state);
	}, 120_000);

	/** `importStep` as it is, except that it throws for `step` */
	const failOn = (step: string) => {
		const real = stepModule.importStep;
		return jest
			.spyOn(stepModule, 'importStep')
			.mockImplementation(async (runtimeFor, info, name, ...rest) => {
				if (name === step) throw new Error('the builder refused the step');
				return real(runtimeFor, info, name, ...rest);
			});
	};
	afterEach(() => jest.restoreAllMocks());

	it('a step that the builder refuses fails its batch, undoes its steps and skips the next batch of the same Safe', async () => {
		failOn('invoke.bySafeAgain');
		const info = _.cloneDeep(flow.record);
		const result = await flow.importNow(file, info);
		expect(result.errors).toEqual([
			`step invoke.bySafeAgain of batch ${hashN()}: the builder refused the step`,
		]);
		expect(result.lines).toContain(
			`skipped: batch ${batchAt(file, 2).safeTxHash} (Safe ${flow.safe}, nonce ${batchAt(file, 2).nonce}) follows batch ${hashN()} that was not imported`,
		);
		expect(result.imported).toEqual([]);
		// invoke.bySafe was imported before invoke.bySafeAgain failed
		expect(info.state['invoke.bySafe']).toBeUndefined();
		expect(info.state).toEqual(flow.record.state);
	}, 120_000);

	it('a step that the builder refuses first in its batch leaves the next step of the batch not imported', async () => {
		failOn('invoke.bySafe');
		const info = _.cloneDeep(flow.record);
		const result = await flow.importNow(file, info);
		expect(result.errors).toHaveLength(1);
		expect(info.state['invoke.bySafeAgain']).toBeUndefined();
		expect(result.imported).toEqual([]);
	}, 120_000);

	it('a plan.json that does not hold together throws before reading the chain', async () => {
		const bad = _.cloneDeep(file);
		batchAt(bad, 0).safeTxHash = `0x${'cd'.repeat(32)}`;
		const info = _.cloneDeep(flow.record);
		const noChain = new Proxy(
			{},
			{
				get: () => {
					throw new Error('the chain was read');
				},
			},
		) as unknown as ChainBuilderRuntime;
		await expect(
			importSafe({
				runtime: noChain,
				deployInfo: info,
				plan: bad,
				chainId: 13370,
				packageRef: bad.package,
				meta: {},
			}),
		).rejects.toBeInstanceOf(ImportSafeError);
		expect(info).toEqual(flow.record);
	}, 120_000);
});
