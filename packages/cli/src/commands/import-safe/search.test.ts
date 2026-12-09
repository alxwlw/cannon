import * as viem from 'viem';
import { LOG_WINDOW, createFinder } from './search';
import { CALL_EXECUTED } from './slice';

const B = 1_000n;
const SAFE = viem.getAddress(`0x${'a1'.repeat(20)}`);
const TL = viem.getAddress(`0x${'71'.repeat(20)}`);
const H1 = `0x${'01'.repeat(32)}` as viem.Hex;
const H2 = `0x${'02'.repeat(32)}` as viem.Hex;
const TX = `0x${'7a'.repeat(32)}` as viem.Hex;
const OP = `0x${'0b'.repeat(32)}` as viem.Hex;
const SUCCESS = viem.toEventSelector('ExecutionSuccess(bytes32,uint256)');
const FAILURE = viem.toEventSelector('ExecutionFailure(bytes32,uint256)');
const hex = (n: bigint) => viem.numberToHex(n);

type Filter = { address: string; topics: unknown[]; fromBlock: string; toBlock: string };
type Log = { topics: viem.Hex[]; data: viem.Hex; transactionHash: viem.Hex };

/** answers each `eth_getLogs` with the logs the test put at a block in the asked range */
function fake(head: bigint, at: Record<string, Log[]> = {}) {
	const asked: Filter[] = [];
	let heads = 0;
	const client = {
		getBlockNumber: async () => {
			heads++;
			return head;
		},
		request: async ({ params }: { method: string; params: [Filter] }) => {
			const f = params[0];
			asked.push(f);
			const [from, to] = [BigInt(f.fromBlock), BigInt(f.toBlock)];
			return Object.entries(at)
				.filter(([k]) => BigInt(k) >= from && BigInt(k) <= to)
				.flatMap(([, v]) => v);
		},
	};
	return { client: client as never, asked, heads: () => heads };
}

const word = (n: number) => viem.pad(viem.toHex(n), { size: 32 });
const indexed = (topic0: viem.Hex, h: viem.Hex): Log => ({
	topics: [topic0, h],
	data: word(0),
	transactionHash: TX,
});
const inData = (topic0: viem.Hex, h: viem.Hex): Log => ({
	topics: [topic0],
	data: viem.concatHex([h, word(5)]),
	transactionHash: TX,
});

describe('createFinder', () => {
	it('the search walks from B to the head in windows of LOG_WINDOW and stops at the first match', async () => {
		const { client, asked } = fake(B + 25_000n, { [String(B + 12_000n)]: [indexed(SUCCESS, H1)] });
		const found = await createFinder(client, B).safeExecution(SAFE, H1);
		expect(found).toEqual({ txHash: TX, success: true });
		expect(LOG_WINDOW).toBe(10_000n);
		expect(asked.map((f) => [f.fromBlock, f.toBlock])).toEqual([
			[hex(B), hex(B + 9_999n)],
			[hex(B + 10_000n), hex(B + 19_999n)],
		]);
		expect(asked[0].address).toBe(SAFE);
		expect(asked[0].topics).toEqual([[SUCCESS, FAILURE]]);
	});

	it('the last window ends at the head', async () => {
		const { client, asked } = fake(B + 25_000n);
		expect(await createFinder(client, B).safeExecution(SAFE, H1)).toBeNull();
		expect(asked).toHaveLength(3);
		expect([asked[2].fromBlock, asked[2].toBlock]).toEqual([hex(B + 20_000n), hex(B + 25_000n)]);
	});

	it('the head is read once per finder', async () => {
		const f = fake(B + 5n);
		const finder = createFinder(f.client, B);
		await finder.safeExecution(SAFE, H1);
		await finder.operationExecution(TL, OP);
		expect(f.heads()).toBe(1);
	});

	it('a search from after the head asks nothing', async () => {
		const { client, asked } = fake(B - 1n);
		expect(await createFinder(client, B).safeExecution(SAFE, H1)).toBeNull();
		expect(asked).toHaveLength(0);
	});

	it('ExecutionSuccess is found with txHash in topics[1] and with txHash in data', async () => {
		const a = fake(B, { [String(B)]: [indexed(SUCCESS, H1)] });
		expect(await createFinder(a.client, B).safeExecution(SAFE, H1)).toEqual({
			txHash: TX,
			success: true,
		});
		const b = fake(B, { [String(B)]: [inData(SUCCESS, H1)] });
		expect(await createFinder(b.client, B).safeExecution(SAFE, H1)).toEqual({
			txHash: TX,
			success: true,
		});
	});

	it('ExecutionFailure gives success false', async () => {
		const { client } = fake(B, { [String(B)]: [inData(FAILURE, H1)] });
		expect(await createFinder(client, B).safeExecution(SAFE, H1)).toEqual({
			txHash: TX,
			success: false,
		});
	});

	it('a log of another safeTxHash is not a match', async () => {
		const { client } = fake(B, { [String(B)]: [indexed(SUCCESS, H2), inData(SUCCESS, H2)] });
		expect(await createFinder(client, B).safeExecution(SAFE, H1)).toBeNull();
	});

	it('operationExecution asks for CallExecuted of the timelock with topic1 = id and returns its transaction hash', async () => {
		const { client, asked } = fake(B + 3n, {
			[String(B + 2n)]: [{ topics: [CALL_EXECUTED, OP, word(0)], data: '0x', transactionHash: TX }],
		});
		expect(await createFinder(client, B).operationExecution(TL, OP)).toBe(TX);
		expect(asked).toHaveLength(1);
		expect(asked[0].address).toBe(TL);
		expect(asked[0].topics).toEqual([CALL_EXECUTED, OP]);
	});
});
