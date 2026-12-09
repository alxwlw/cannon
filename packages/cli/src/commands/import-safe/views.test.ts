import type { ChainBuilderRuntime } from '@usecannon/builder';
import * as viem from 'viem';
import { CallView, viewRuntime } from './views';

const X = `0x${'aa'.repeat(32)}` as viem.Hex;
const OTHER = `0x${'bb'.repeat(32)}` as viem.Hex;
const SAFE = viem.getAddress('0x00000000000000000000000000000000000000a1');
const REAL_FROM = viem.getAddress('0x00000000000000000000000000000000000000a2');
const REAL_TO = viem.getAddress('0x00000000000000000000000000000000000000a3');
const T1 = viem.getAddress('0x00000000000000000000000000000000000000b1');
const T2 = viem.getAddress('0x00000000000000000000000000000000000000b2');
const log = (n: number) => ({ address: T1, data: `0x0${n}`, topics: [] }) as unknown as viem.Log;

const views: CallView[] = [
	{ txHash: X, from: SAFE, to: T1, input: '0x1111', logs: [log(1)] },
	{ txHash: X, from: SAFE, to: T2, input: '0x2222', logs: [log(2), log(3)] },
];

/** answers from objects keyed by hash and counts the questions that reach it */
function fixture() {
	const asked: string[] = [];
	const provider = {
		chainId: 7,
		getTransaction: async ({ hash }: { hash: viem.Hex }) => {
			asked.push(`txn ${hash}`);
			return { hash, from: REAL_FROM, to: REAL_TO, input: '0x00', blockNumber: 9n };
		},
		getTransactionReceipt: async ({ hash }: { hash: viem.Hex }) => {
			asked.push(`receipt ${hash}`);
			return {
				transactionHash: hash,
				from: REAL_FROM,
				to: REAL_TO,
				logs: [log(9)],
				contractAddress: REAL_TO,
				blockNumber: 9n,
				gasUsed: 21000n,
			};
		},
		getBlock: async () => {
			asked.push('block');
			return { number: 9n };
		},
	};
	const real = {
		provider,
		misc: { artifacts: {} as Record<string, unknown> },
		getArtifact(name: string) {
			return this.misc.artifacts[name];
		},
	};
	return { asked, real, runtime: real as unknown as ChainBuilderRuntime };
}

describe('viewRuntime', () => {
	it('getTransaction and getTransactionReceipt of the execution hash answer with the calls in order', async () => {
		const { runtime } = fixture();
		const view = viewRuntime(runtime, views, 'invoke.S');

		const t1 = await view.provider.getTransaction({ hash: X });
		const t2 = await view.provider.getTransaction({ hash: X });
		expect([t1.from, t1.to, t1.input, t1.blockNumber]).toEqual([SAFE, T1, '0x1111', 9n]);
		expect([t2.from, t2.to, t2.input, t2.hash]).toEqual([SAFE, T2, '0x2222', X]);

		const r1 = await view.provider.getTransactionReceipt({ hash: X });
		const r2 = await view.provider.getTransactionReceipt({ hash: X });
		expect(r1.logs).toEqual([log(1)]);
		expect(r2.logs).toEqual([log(2), log(3)]);
		expect([r1.from, r1.to, r1.contractAddress]).toEqual([SAFE, T1, null]);
		expect([r2.from, r2.to, r2.contractAddress]).toEqual([SAFE, T2, null]);
		expect([r1.blockNumber, r1.gasUsed, r1.transactionHash]).toEqual([9n, 21000n, X]);
	});

	it('the two methods keep separate cursors', async () => {
		const { runtime } = fixture();
		const view = viewRuntime(runtime, views, 'deploy.D');

		const t = await view.provider.getTransaction({ hash: X });
		const r = await view.provider.getTransactionReceipt({ hash: X });
		expect([t.to, r.to]).toEqual([T1, T1]);
		expect(r.logs).toEqual([log(1)]);
	});

	it('asking past the calls throws naming the step', async () => {
		const { runtime } = fixture();
		const view = viewRuntime(runtime, views, 'invoke.S');
		await view.provider.getTransactionReceipt({ hash: X });
		await view.provider.getTransactionReceipt({ hash: X });

		await expect(view.provider.getTransactionReceipt({ hash: X })).rejects.toThrow(
			'import-safe: the builder asked step invoke.S for more transactions than its 2 calls',
		);
		// the other method has its own cursor, still at the start
		await expect(view.provider.getTransaction({ hash: X })).resolves.toMatchObject({ to: T1 });
	});

	it('other hashes and other methods go to the real provider', async () => {
		const { runtime, asked } = fixture();
		const view = viewRuntime(runtime, views, 'invoke.S');

		const t = await view.provider.getTransaction({ hash: OTHER });
		const r = await view.provider.getTransactionReceipt({ hash: OTHER });
		expect([t.from, t.to, t.input]).toEqual([REAL_FROM, REAL_TO, '0x00']);
		expect([r.to, r.contractAddress, r.logs]).toEqual([REAL_TO, REAL_TO, [log(9)]]);
		await expect(view.provider.getBlock({ blockNumber: 9n })).resolves.toEqual({ number: 9n });
		expect((view.provider as unknown as { chainId: number }).chainId).toBe(7);
		expect(asked).toEqual([`txn ${OTHER}`, `receipt ${OTHER}`, 'block']);
		// the cursors did not move: the first call still answers
		await expect(view.provider.getTransaction({ hash: X })).resolves.toMatchObject({ to: T1 });
	});

	it('matches the execution hash whatever its case', async () => {
		const { runtime } = fixture();
		const view = viewRuntime(runtime, views, 'invoke.S');
		const upper = `0x${'AA'.repeat(32)}` as viem.Hex;

		await expect(view.provider.getTransaction({ hash: upper })).resolves.toMatchObject({
			from: SAFE,
			to: T1,
		});
	});

	it('the view runtime reads the misc of the real runtime', async () => {
		const { runtime, real } = fixture();
		const view = viewRuntime(runtime, views, 'deploy.D');
		const artifact = { contractName: 'A' };
		real.misc.artifacts.A = artifact;

		expect(view.misc).toBe(real.misc);
		expect((view as unknown as { getArtifact(n: string): unknown }).getArtifact('A')).toBe(
			artifact,
		);
	});
});
