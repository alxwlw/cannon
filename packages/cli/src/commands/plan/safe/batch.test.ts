import * as viem from 'viem';
import { DOMAIN_SEPARATOR_TYPEHASH, multiSendCandidates, SAFE_TX_TYPEHASH } from './abi';
import { batchesOf, cutStages, encodeMultiSend, proposeLine, toSafeTx } from './batch';
import type { CapturedTx, SafeBatchStage, SafeReport, TimelockStage } from './types';

const addr = (n: number): viem.Address => `0x${n.toString(16).padStart(40, '0')}`;
const S = addr(0xa01);
const S2 = addr(0xa02);
const E = addr(0xb01);
const A = addr(0xc01);
const B = addr(0xc02);
const M = addr(0xd01);

const tx = (step: string, from: viem.Address, extra: Partial<CapturedTx> = {}): CapturedTx => ({
	step,
	from,
	to: A,
	value: 0n,
	data: '0x',
	...extra,
});

describe('cutStages', () => {
	it('groups neighbours of one signer and cuts on every change of signer', () => {
		const [a, b, c, d, e, f] = [
			tx('a', S),
			tx('b', S),
			tx('c', E),
			tx('d', S),
			tx('e', E),
			tx('f', E),
		];
		const stages = cutStages([a, b, c, d, e, f], (x) => (x === S ? 'safe' : 'signer'));
		expect(stages).toEqual([
			{ kind: 'safe', safe: S, calls: [a, b] },
			{ kind: 'signer', signer: E, calls: [c] },
			{ kind: 'safe', safe: S, calls: [d] },
			{ kind: 'signer', signer: E, calls: [e, f] },
		]);
	});

	it('a timelock is a stage of its own and closes the stage of its neighbour', () => {
		const [a, b, c, d] = [tx('a', S), tx('b', M), tx('c', M), tx('d', S)];
		const stages = cutStages([a, b, c, d], (x) => (x === S ? 'safe' : 'timelock'));
		expect(stages).toEqual([
			{ kind: 'safe', safe: S, calls: [a] },
			{ kind: 'timelock', timelock: M, calls: [b, c] },
			{ kind: 'safe', safe: S, calls: [d] },
		]);
	});

	it('two Safes that alternate are separate stages', () => {
		const [a, b, c] = [tx('a', S), tx('b', S2), tx('c', S)];
		const stages = cutStages([a, b, c], () => 'safe');
		expect(stages).toEqual([
			{ kind: 'safe', safe: S, calls: [a] },
			{ kind: 'safe', safe: S2, calls: [b] },
			{ kind: 'safe', safe: S, calls: [c] },
		]);
	});
});

describe('batchesOf', () => {
	const batch = (nonce: string) => ({ kind: 'batch', nonce }) as unknown as SafeBatchStage;
	const timelock = (schedule: SafeBatchStage | null, execute: TimelockStage['execute']) =>
		({ kind: 'timelock', schedule, execute }) as unknown as TimelockStage;

	it('lists the nested batches in stage order', () => {
		const stages: SafeReport['stages'] = [
			batch('1'),
			{ kind: 'signer', signer: E, calls: [] },
			timelock(batch('2'), batch('3')),
			timelock(null, { kind: 'send', command: 'cast send' }),
			timelock(null, null),
			batch('4'),
		];
		expect(batchesOf({ stages }).map((b) => b.nonce)).toEqual(['1', '2', '3', '4']);
	});
});

describe('encodeMultiSend', () => {
	it('packs operation, to, value, data length and data for each call', () => {
		const calls = [
			{ to: A, value: 0n, data: '0x12345678' as viem.Hex },
			{ to: B, value: 5n, data: '0x' as viem.Hex },
		];
		const packed = viem.concat([
			'0x00',
			A,
			viem.numberToHex(0n, { size: 32 }),
			viem.numberToHex(4n, { size: 32 }),
			'0x12345678',
			'0x00',
			B,
			viem.numberToHex(5n, { size: 32 }),
			viem.numberToHex(0n, { size: 32 }),
		]);
		expect(encodeMultiSend(calls)).toBe(
			viem.concat(['0x8d80ff0a', viem.encodeAbiParameters([{ type: 'bytes' }], [packed])]),
		);
	});
});

describe('toSafeTx', () => {
	const noGas = {
		safeTxGas: 0n,
		baseGas: 0n,
		gasPrice: 0n,
		gasToken: viem.zeroAddress,
		refundReceiver: viem.zeroAddress,
	};

	it('one call is a plain CALL with its own value', () => {
		expect(toSafeTx([tx('a', S, { to: A, value: 7n, data: '0xabcd' })], M, 3n)).toEqual({
			to: A,
			value: 7n,
			data: '0xabcd',
			operation: 0,
			nonce: 3n,
			...noGas,
		});
	});

	it('several calls are a DELEGATECALL to MultiSendCallOnly with value 0', () => {
		const calls = [tx('a', S, { to: A, data: '0xabcd' }), tx('b', S, { to: B, value: 5n })];
		expect(toSafeTx(calls, M, 4n)).toEqual({
			to: M,
			value: 0n,
			data: encodeMultiSend([
				{ to: A, value: 0n, data: '0xabcd' },
				{ to: B, value: 5n, data: '0x' },
			]),
			operation: 1,
			nonce: 4n,
			...noGas,
		});
	});

	it('a CREATE call cannot become a SafeTx', () => {
		expect(() => toSafeTx([tx('a', S, { to: null })], M, 0n)).toThrow(/contract creation/);
	});
});

describe('proposeLine', () => {
	it('prints the cast command with the operation of the SafeTx', () => {
		const one = toSafeTx([tx('a', S, { to: A, value: 7n, data: '0xabcd' })], M, 3n);
		expect(proposeLine(S, one)).toBe(
			`cast safe propose ${S} ${A} --data 0xabcd --value 7 --operation call --nonce 3 --rpc-url "$RPC_URL"`,
		);
		const many = toSafeTx([tx('a', S, { to: A }), tx('b', S, { to: B })], M, 4n);
		expect(proposeLine(S, many)).toBe(
			`cast safe propose ${S} ${M} --data ${many.data} --value 0 --operation delegate-call --nonce 4 --rpc-url "$RPC_URL"`,
		);
	});
});

describe('abi table', () => {
	it('multiSendCandidates lists the canonical MultiSendCallOnly of each version', () => {
		expect(multiSendCandidates('1.3.0')).toEqual([
			'0x40A2aCCbd92BCA938b02010E17A5b8929b49130D',
			'0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B',
		]);
		expect(multiSendCandidates('1.4.1')).toEqual(['0x9641d764fc13c8B624c04430C7356C1C7C8102e2']);
	});

	it("the typehashes are Safe's", () => {
		expect(
			viem.keccak256(
				viem.toBytes(
					'SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)',
				),
			),
		).toBe(SAFE_TX_TYPEHASH);
		expect(
			viem.keccak256(viem.toBytes('EIP712Domain(uint256 chainId,address verifyingContract)')),
		).toBe(DOMAIN_SEPARATOR_TYPEHASH);
	});
});
