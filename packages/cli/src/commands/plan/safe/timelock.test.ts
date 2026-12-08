import type { DeploymentState } from '@usecannon/builder';
import * as viem from 'viem';
import { callKey, fakeReader } from '../__fixtures__/reader';
import { TIMELOCK_ABI } from './abi';
import {
	castExecuteLine,
	executeCallData,
	onChainOperationId,
	operationId,
	operationOf,
	operationSalt,
	operationState,
	probeTimelock,
	scheduleCallData,
	TimelockOperation,
} from './timelock';
import type { CapturedTx } from './types';

const TL = viem.getAddress('0x00000000000000000000000000000000000071c0');
const T1 = viem.getAddress('0x0000000000000000000000000000000000000c01');
const T2 = viem.getAddress('0x0000000000000000000000000000000000000c02');
const FROM = viem.getAddress('0x0000000000000000000000000000000000005afe');
const PROPOSER = `0x${'a1'.repeat(32)}` as viem.Hex;
const EXECUTOR = `0x${'e2'.repeat(32)}` as viem.Hex;
const SALT = `0x${'11'.repeat(32)}` as viem.Hex;
const ID = `0x${'cd'.repeat(32)}` as viem.Hex;
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as viem.Hex;

const captured = (step: string, to: viem.Address | null, value: bigint, data: viem.Hex) =>
	({ step, from: FROM, to, value, data }) satisfies CapturedTx;

const operation: TimelockOperation = {
	targets: [T1, T2],
	values: [0n, 5n],
	payloads: ['0x12345678', '0x'],
	predecessor: viem.zeroHash,
	salt: SALT,
};

const timelockValues = (open: boolean) => ({
	[callKey(TL, 'getMinDelay', [])]: 3600n,
	[callKey(TL, 'PROPOSER_ROLE', [])]: PROPOSER,
	[callKey(TL, 'EXECUTOR_ROLE', [])]: EXECUTOR,
	[callKey(TL, 'hasRole', [EXECUTOR, viem.zeroAddress])]: open,
});

describe('probeTimelock', () => {
	it('reads minDelay, the two roles and whether EXECUTOR_ROLE is open', async () => {
		for (const open of [true, false]) {
			const reader = fakeReader({ code: { [TL]: '0x00' }, values: timelockValues(open) });
			expect(await probeTimelock(reader, TL)).toEqual({
				address: TL,
				minDelay: 3600n,
				proposerRole: PROPOSER,
				executorRole: EXECUTOR,
				openExecutor: open,
			});
		}
	});

	it('is null for an address without code', async () => {
		expect(await probeTimelock(fakeReader({ values: timelockValues(true) }), TL)).toBeNull();
	});

	it('is null when getMinDelay or a role getter reverts', async () => {
		for (const missing of ['getMinDelay', 'PROPOSER_ROLE', 'EXECUTOR_ROLE']) {
			const values: Record<string, unknown> = timelockValues(true);
			delete values[callKey(TL, missing, [])];
			expect(await probeTimelock(fakeReader({ code: { [TL]: '0x00' }, values }), TL)).toBeNull();
		}
	});

	it('rethrows a transport error', async () => {
		const down = new viem.HttpRequestError({ url: 'http://rpc.invalid', status: 503 });
		const values = { ...timelockValues(true), [callKey(TL, 'getMinDelay', [])]: down };
		await expect(probeTimelock(fakeReader({ code: { [TL]: '0x00' }, values }), TL)).rejects.toBe(
			down,
		);
	});
});

describe('operationId', () => {
	// cast keccak $(cast abi-encode "f(address[],uint256[],bytes[],bytes32,bytes32)" \
	//   "[0x0000000000000000000000000000000000000c01,0x0000000000000000000000000000000000000c02]" "[0,5]" \
	//   "[0x12345678,0x]" 0x0000000000000000000000000000000000000000000000000000000000000000 \
	//   0x1111111111111111111111111111111111111111111111111111111111111111)
	it('matches a fixed vector computed by cast', () => {
		expect(operationId(operation)).toBe(
			'0x90ef4ba62aca3c0e7f90dfb3e80c66bd741f6a75095fcbe753d049483f8d0a0b',
		);
	});

	it('onChainOperationId asks hashOperationBatch with the operation', async () => {
		const reader = fakeReader({
			values: {
				[callKey(TL, 'hashOperationBatch', [
					operation.targets,
					operation.values,
					operation.payloads,
					operation.predecessor,
					operation.salt,
				])]: ID,
			},
		});
		expect(await onChainOperationId(reader, TL, operation)).toBe(ID);
	});
});

describe('operationOf', () => {
	it('keeps the calls in order as targets, values and payloads', () => {
		const op = operationOf(
			[
				captured('invoke.b', T2, 5n, '0x'),
				captured('invoke.a', T1, 0n, '0x12345678'),
				captured('invoke.c', T2, 7n, '0xab'),
			],
			SALT,
		);

		expect(op).toEqual({
			targets: [T2, T1, T2],
			values: [5n, 0n, 7n],
			payloads: ['0x', '0x12345678', '0xab'],
			predecessor: viem.zeroHash,
			salt: SALT,
		});
	});

	it('throws on a contract creation', () => {
		expect(() =>
			operationOf(
				[captured('invoke.a', T1, 0n, '0x'), captured('deploy.x', null, 0n, '0x60')],
				SALT,
			),
		).toThrow('deploy.x: a timelock operation cannot deploy without create2');
	});
});

describe('operationSalt', () => {
	const state = (txns: Record<string, string>, contracts: Record<string, string> = {}) =>
		({
			'invoke.a': {
				artifacts: {
					txns: Object.fromEntries(Object.entries(txns).map(([k, hash]) => [k, { hash }])),
					contracts: Object.fromEntries(
						Object.entries(contracts).map(([k, deployTxnHash]) => [k, { deployTxnHash }]),
					),
				},
			},
		}) as unknown as DeploymentState;
	const encode = (steps: string[], hashes: viem.Hex[][]) =>
		viem.keccak256(
			viem.encodeAbiParameters([{ type: 'string[]' }, { type: 'bytes32[][]' }], [steps, hashes]),
		);

	it('is the same for the same steps and the same record', () => {
		const s = state({ one: h(1), two: h(2) });
		expect(operationSalt(['invoke.a'], s)).toBe(operationSalt(['invoke.a'], structuredClone(s)));
		expect(operationSalt(['invoke.a'], s)).toBe(encode(['invoke.a'], [[h(1), h(2)]]));
	});

	it('the salt does not depend on the order of artifacts', () => {
		const forward = state({ one: h(1), two: h(2) }, { c1: h(3), c2: h(4) });
		const backward = state({ two: h(2), one: h(1) }, { c2: h(4), c1: h(3) });
		const mixed = state({ one: h(2), two: h(1) }, { c1: h(4), c2: h(3), c3: h(1) });

		expect(operationSalt(['invoke.a'], backward)).toBe(operationSalt(['invoke.a'], forward));
		expect(operationSalt(['invoke.a'], mixed)).toBe(operationSalt(['invoke.a'], forward));
		expect(operationSalt(['invoke.a'], forward)).toBe(
			encode(['invoke.a'], [[h(1), h(2), h(3), h(4)]]),
		);
	});

	it('differs when a previous transaction of a step differs', () => {
		expect(operationSalt(['invoke.a'], state({ one: h(1) }))).not.toBe(
			operationSalt(['invoke.a'], state({ one: h(2) })),
		);
	});

	it('a step without state counts as no hashes', () => {
		const withState = operationSalt(['invoke.a'], state({ one: h(1) }));
		const without = operationSalt(['invoke.a'], {});

		expect(without).not.toBe(withState);
		expect(without).toBe(encode(['invoke.a'], [[]]));
	});

	it('ignores a hash that is not 32 bytes of hex', () => {
		const noisy = state({ one: h(1), blank: '', short: '0x12', word: 'not a hash' });
		expect(operationSalt(['invoke.a'], noisy)).toBe(encode(['invoke.a'], [[h(1)]]));
	});

	it('lower-cases a hash and counts it once', () => {
		const upper = `0x${'AB'.repeat(32)}`;
		const noisy = state({ one: upper }, { c: upper.toLowerCase() });
		expect(operationSalt(['invoke.a'], noisy)).toBe(
			encode(['invoke.a'], [[`0x${'ab'.repeat(32)}` as viem.Hex]]),
		);
	});
});

describe('operationState', () => {
	const answers = (done: boolean, ready: boolean, pending: boolean, timestamp: bigint) =>
		fakeReader({
			values: {
				[callKey(TL, 'isOperationDone', [ID])]: done,
				[callKey(TL, 'isOperationReady', [ID])]: ready,
				[callKey(TL, 'isOperationPending', [ID])]: pending,
				[callKey(TL, 'getTimestamp', [ID])]: timestamp,
			},
		});

	it.each([
		['unscheduled', false, false, false, 0n],
		['pending', false, false, true, 5000n],
		['ready', false, true, true, 4000n],
		['done', true, false, false, 1n],
	] as const)('tells %s apart', async (state, done, ready, pending, timestamp) => {
		expect(await operationState(answers(done, ready, pending, timestamp), TL, ID)).toEqual({
			state,
			timestamp,
		});
	});
});

describe('calldata', () => {
	it('scheduleCallData and executeCallData decode back to the operation', () => {
		const args = [
			operation.targets,
			operation.values,
			operation.payloads,
			operation.predecessor,
			operation.salt,
		];
		const schedule = viem.decodeFunctionData({
			abi: TIMELOCK_ABI,
			data: scheduleCallData(operation, 7200n),
		});
		const execute = viem.decodeFunctionData({
			abi: TIMELOCK_ABI,
			data: executeCallData(operation),
		});

		expect(schedule.functionName).toBe('scheduleBatch');
		expect(schedule.args).toEqual([...args, 7200n]);
		expect(execute.functionName).toBe('executeBatch');
		expect(execute.args).toEqual(args);
	});
});

describe('castExecuteLine', () => {
	it('castExecuteLine quotes the arrays and keeps an empty payload as 0x', () => {
		const lower = { ...operation, targets: [T1.toLowerCase(), T2.toLowerCase()] as viem.Address[] };
		expect(castExecuteLine(TL.toLowerCase() as viem.Address, lower)).toBe(
			`cast send ${viem.getAddress(TL)} "executeBatch(address[],uint256[],bytes[],bytes32,bytes32)" ` +
				`"[${viem.getAddress(T1)},${viem.getAddress(T2)}]" "[0,5]" "[0x12345678,0x]" ${viem.zeroHash} ${SALT} ` +
				'--rpc-url "$RPC_URL"',
		);
	});
});
