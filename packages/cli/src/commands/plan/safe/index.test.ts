import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import type { DeploymentState } from '@usecannon/builder';
import { spawnAnvil } from '../__fixtures__/anvil';
import fixture from '../__fixtures__/PlanFixture.json';
import {
	SAFE_OWNERS,
	deploySafe,
	ethSignSafeTx,
	installSafe141,
	signSafeTx,
} from '../__fixtures__/safe';
import { PinnedChain, createChainReader } from '../read';
import { multiSendCandidates } from './abi';
import { toSafeTx } from './batch';
import type { Capture } from './capture';
import { safeTxHashes } from './hash';
import { planSafe } from './index';
import { SafeInfo, onChainSafeTxHash, probeSafe } from './probe';
import type { CapturedTx, SafeBatchStage } from './types';

const CHAIN_ID = 13370;
const CANONICAL_141: viem.Address = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';
const E: viem.Address = viem.getAddress('0x0000000000000000000000000000000000000e01');
const E2: viem.Address = viem.getAddress('0x0000000000000000000000000000000000000e02');
const T1: viem.Address = viem.getAddress('0x0000000000000000000000000000000000000c01');
const T2: viem.Address = viem.getAddress('0x0000000000000000000000000000000000000c02');
const T3: viem.Address = viem.getAddress('0x0000000000000000000000000000000000000c03');
const KNOWN: viem.Address = viem.getAddress('0x00000000000000000000000000000000000000ab');
const NO_CODE: viem.Address = viem.getAddress('0x000000000000000000000000000000000000dead');
const APPROVE = viem.parseAbi(['function approveHash(bytes32 hashToApprove)']);
const SET_VALUE = viem.parseAbi(['function setValue(uint256 v)']);

describe('planSafe', () => {
	let chain: { url: string; stop(): Promise<void> };
	let reader: PinnedChain;
	let A: viem.Address;
	let safeA: SafeInfo;
	const owners = SAFE_OWNERS.slice(0, 3);

	const tx = (
		from: viem.Address,
		to: viem.Address | null,
		data: viem.Hex = '0x',
		step = 'invoke.x',
	): CapturedTx => ({
		step,
		from,
		to,
		value: 0n,
		data,
	});
	const capture = (txs: CapturedTx[], over: Partial<Capture> = {}): Capture => ({
		txs,
		failed: new Map(),
		unattributed: [],
		state: {
			'deploy.fixture': {
				version: 1,
				hash: null,
				artifacts: { contracts: { fixture: { address: KNOWN, abi: fixture.abi } } },
			},
		} as unknown as DeploymentState,
		...over,
	});
	const batches = (r: { stages: { kind: string }[] }) =>
		r.stages.filter((s) => s.kind === 'batch') as SafeBatchStage[];

	beforeAll(async () => {
		chain = await spawnAnvil({ chainId: CHAIN_ID });
		await installSafe141(chain.url);
		A = await deploySafe(chain.url, { owners: owners.map((o) => o.address), threshold: 2 });
		reader = await createChainReader(chain.url);
		safeA = (await probeSafe(reader, A)) as SafeInfo;
	}, 60_000);

	afterAll(async () => {
		await chain?.stop();
	});

	const plan = (cap: Capture, extra: Partial<Parameters<typeof planSafe>[0]> = {}, r = reader) =>
		planSafe({
			reader: r,
			chainId: CHAIN_ID,
			capture: cap,
			safe: safeA,
			recordState: {},
			partialRecord: false,
			...extra,
		});

	it("cuts batches, numbers nonces from the chain and matches Safe's hashes", async () => {
		const report = await plan(capture([tx(A, T1), tx(A, T2), tx(E, T3), tx(A, T1, '0x1234')]));

		expect(report.errors).toEqual([]);
		expect(report.stages.map((s) => s.kind)).toEqual(['batch', 'signer', 'batch']);
		const [first, second] = batches(report);
		expect(first.nonce).toBe('0');
		expect(first.calls.length).toBe(2);
		expect(first.tx.operation).toBe(1);
		expect(first.tx.to).toBe(CANONICAL_141);
		expect(second.nonce).toBe('1');
		expect(second.tx.operation).toBe(0);
		expect(second.tx.to).toBe(T1);
		expect(report.stages[1]).toEqual({
			kind: 'signer',
			signer: E,
			calls: [expect.objectContaining({ to: T3 })],
		});
		for (const b of [first, second]) {
			const t = toSafeTx(
				b.calls.map((c) => tx(A, c.to as viem.Address, c.data as viem.Hex)),
				CANONICAL_141,
				BigInt(b.nonce),
			);
			expect(b.safeTxHash).toBe(await onChainSafeTxHash(reader, A, t));
			expect(b.threshold).toBe(2);
			expect(b.confirmations).toBe(0);
			expect(b.propose.startsWith(`cast safe propose ${A}`)).toBe(true);
		}
		expect(report.safes[0].multiSend).toBe(CANONICAL_141);
		expect(report.safes[0]).not.toHaveProperty('multiSendUnresolved');
		expect(report.safes[0].address).toBe(A);
	}, 60_000);

	it('--safe-nonce starts the numbering', async () => {
		const report = await plan(capture([tx(A, T1), tx(E, T3), tx(A, T2)]), { nonce: 5n });

		expect(batches(report).map((b) => b.nonce)).toEqual(['5', '6']);
	}, 60_000);

	it("owners' signatures are counted, and one under an unknown hash is reported", async () => {
		const calls = [tx(A, T1), tx(A, T2)];
		const mk = (nonce: bigint) => toSafeTx(calls, CANONICAL_141, nonce);
		const real = mk(0n);
		const other = mk(9n);
		const otherHash = safeTxHashes({ chainId: CHAIN_ID, safe: A, tx: other }).safeTxHash;
		const realHash = safeTxHashes({ chainId: CHAIN_ID, safe: A, tx: real }).safeTxHash;
		const sigs = await Promise.all(
			owners.slice(0, 2).map((o) => signSafeTx(o, { chainId: CHAIN_ID, safe: A, tx: real })),
		);
		const stray = await signSafeTx(owners[0], { chainId: CHAIN_ID, safe: A, tx: other });
		const stranger = await signSafeTx(
			viemAccounts.privateKeyToAccount(
				viemAccounts.generatePrivateKey(),
			) as unknown as viem.HDAccount,
			{
				chainId: CHAIN_ID,
				safe: A,
				tx: mk(8n),
			},
		);
		const strangerHash = safeTxHashes({ chainId: CHAIN_ID, safe: A, tx: mk(8n) }).safeTxHash;

		const report = await plan(capture(calls), {
			signatures: new Map([
				[realHash.toLowerCase(), viem.concat(sigs)],
				[otherHash.toLowerCase(), stray],
				[strangerHash.toLowerCase(), stranger],
			]),
		});

		const [b] = batches(report);
		expect(b.confirmations).toBe(2);
		expect(b.signatures.map((s) => [s.signer, s.accepted])).toEqual([
			[owners[0].address, true],
			[owners[1].address, true],
		]);
		expect(report.unknownSignatures).toEqual([
			{
				safeTxHash: otherHash.toLowerCase(),
				signer: owners[0].address,
				kind: 'ecdsa',
				owner: true,
				accepted: false,
				error: 'no batch of this plan has this safeTxHash',
			},
			{
				safeTxHash: strangerHash.toLowerCase(),
				signer: expect.any(String),
				kind: 'ecdsa',
				owner: false,
				accepted: false,
				error: 'no batch of this plan has this safeTxHash',
			},
		]);
		expect(report.unknownSignatures[1].signer).not.toBe(owners[0].address);
	}, 60_000);

	it('every call row carries the logs of its send, and a call without them has no logs key', async () => {
		const topic = viem.keccak256(viem.toHex('Ping(uint256)'));
		const withLogs: CapturedTx = {
			...tx(A, T1, '0x', 'invoke.a'),
			logs: [
				{ address: '0xdac17f958d2ee523a2206206994597c13d831ec7', topic0: topic },
				{ address: T2, topic0: null },
			],
		};
		const without = tx(A, T2, '0x', 'invoke.b');

		const report = await plan(capture([withLogs, without]));

		const [b] = batches(report);
		expect(b.calls[0].logs).toEqual([
			{ address: viem.getAddress('0xdac17f958d2ee523a2206206994597c13d831ec7'), topic0: topic },
			{ address: T2, topic0: null },
		]);
		expect('logs' in b.calls[1]).toBe(false);
	}, 60_000);

	it('a failed step stops the batches', async () => {
		const report = await plan(
			capture([tx(A, T1)], { failed: new Map([['invoke.x', 'execution reverted: no']]) }),
		);

		expect(report.errors).toEqual([{ step: 'invoke.x', detail: 'execution reverted: no' }]);
		expect(report.stages).toEqual([]);
	}, 60_000);

	it('an unattributed send is an error with its step', async () => {
		const report = await plan(
			capture([tx(A, T1)], { unattributed: ['eth_sendRawTransaction in invoke.y'] }),
		);

		expect(report.errors).toEqual([expect.objectContaining({ step: 'invoke.y' })]);
		expect(report.errors[0].detail).toContain('eth_sendRawTransaction');
		expect(report.stages).toEqual([]);
	}, 60_000);

	it('a CREATE from the Safe is an error', async () => {
		const report = await plan(capture([tx(A, null, '0x6000', 'deploy.c')]));

		expect(report.errors).toEqual([
			{ step: 'deploy.c', detail: expect.stringContaining('create2') },
		]);
		expect(report.stages).toEqual([]);
	}, 60_000);

	it('a sender that is a Safe of an unsupported version is an error', async () => {
		const odd: typeof reader = {
			...reader,
			getCode: async (a) => (a === E2 ? '0x00' : reader.getCode(a)),
			call: async (a, fn, args) =>
				a === E2 && fn.name === 'VERSION' ? '1.2.0' : reader.call(a, fn, args),
		};

		const report = await plan(capture([tx(E2, T1, '0x', 'invoke.odd')]), {}, odd);

		expect(report.errors).toEqual([
			{ step: 'invoke.odd', detail: expect.stringContaining('1.2.0') },
		]);
		expect(report.errors[0].detail).toContain(E2);
		expect(report.stages).toEqual([]);
		expect(report.safes.map((s) => s.address)).toEqual([A]);
	}, 60_000);

	it('a hash that Safe computes differently is an error', async () => {
		const wrong = viem.keccak256('0x99');
		const odd: typeof reader = {
			...reader,
			call: async (a, fn, args) =>
				fn.name === 'getTransactionHash' ? wrong : reader.call(a, fn, args),
		};

		const report = await plan(capture([tx(A, T1)]), {}, odd);

		const real = safeTxHashes({
			chainId: CHAIN_ID,
			safe: A,
			tx: toSafeTx([tx(A, T1)], CANONICAL_141, 0n),
		}).safeTxHash;
		expect(report.errors.length).toBe(1);
		expect(report.errors[0].detail).toContain(wrong);
		expect(report.errors[0].detail).toContain(real);
		expect(report.stages).toEqual([]);
	}, 60_000);

	it('the safe section says whether the record is partial', async () => {
		const wrong = viem.keccak256('0x98');
		const ok = capture([tx(A, T1)]);

		expect((await plan(ok, { partialRecord: true })).partialRecord).toBe(true);
		expect((await plan(ok, { partialRecord: false })).partialRecord).toBe(false);
		// the early return with errors carries the flag too
		const refused = await plan(ok, {
			partialRecord: true,
			safe: { ...safeA, domainSeparator: wrong },
		});
		expect(refused.errors.length).toBe(1);
		const early = await plan(
			capture([tx(A, T1)], { failed: new Map([['invoke.x', 'reverted']]) }),
			{ partialRecord: true },
		);
		expect(early.stages).toEqual([]);
		expect(early.partialRecord).toBe(true);
	}, 60_000);

	it('a domain separator that differs from the Safe is an error', async () => {
		const wrong = viem.keccak256('0x98');

		const report = await planSafe({
			reader,
			chainId: CHAIN_ID,
			capture: capture([tx(A, T1)]),
			safe: { ...safeA, domainSeparator: wrong },
			recordState: {},
			partialRecord: false,
		});

		expect(report.errors.length).toBe(1);
		expect(report.errors[0].detail).toContain(wrong);
		expect(report.stages).toEqual([]);
	}, 60_000);

	it('a batch of several calls without MultiSendCallOnly is an error', async () => {
		const report = await plan(capture([tx(A, T1), tx(A, T2), tx(E, T3), tx(A, T1)]), {
			multiSend: NO_CODE,
		});

		expect(report.errors.length).toBe(1);
		expect(report.errors[0].detail).toContain(NO_CODE);
		expect(report.errors[0].step).toBe('invoke.x');
		expect(report.stages.map((s) => s.kind)).toEqual(['signer', 'batch']);
		expect(batches(report)[0].nonce).toBe('1');
		expect(report.safes[0].multiSend).toBeNull();
		expect(report.safes[0].multiSendUnresolved).toBe(true);
	}, 60_000);

	it('a call to a known contract is decoded', async () => {
		const known = viem.encodeFunctionData({
			abi: SET_VALUE,
			functionName: 'setValue',
			args: [43n],
		});
		const foreign = viem.encodeFunctionData({
			abi: SET_VALUE,
			functionName: 'setValue',
			args: [44n],
		});

		const report = await plan(
			capture([tx(A, KNOWN, known), tx(A, T1, foreign), tx(A, KNOWN, '0xdeadbeef')]),
			{
				multiSend: CANONICAL_141,
			},
		);

		const [b] = batches(report);
		expect(b.calls[0]).toMatchObject({
			to: KNOWN,
			contract: 'fixture',
			func: 'setValue',
			args: ['43'],
		});
		// a target outside the state has no name
		expect(b.calls[1]).not.toHaveProperty('contract');
		expect(b.calls[1].func).toBeUndefined();
		expect(b.calls[1].args).toBeUndefined();
		expect(b.calls[2].func).toBeUndefined();
		expect(b.calls[2].data).toBe('0xdeadbeef');
		expect(multiSendCandidates('1.4.1')[0]).toBe(CANONICAL_141);
	}, 60_000);

	it('a nested import contract is decoded', async () => {
		const data = viem.encodeFunctionData({ abi: SET_VALUE, functionName: 'setValue', args: [7n] });
		const cap = capture([tx(A, T2, data)], {
			state: {
				'clone.x': {
					version: 1,
					hash: null,
					artifacts: {
						imports: { x: { contracts: { inner: { address: T2, abi: fixture.abi } } } },
					},
				},
			} as unknown as DeploymentState,
		});

		const report = await plan(cap);

		expect(batches(report)[0].calls[0]).toMatchObject({
			contract: 'inner',
			func: 'setValue',
			args: ['7'],
		});
	}, 60_000);

	it('a transport error while probing a sender is not swallowed', async () => {
		const down = Object.assign(new Error('HTTP request failed'), { name: 'HttpRequestError' });
		const broken: typeof reader = {
			...reader,
			getCode: async (a) => {
				if (a === E2) throw down;
				return reader.getCode(a);
			},
		};

		await expect(plan(capture([tx(E2, T1)]), {}, broken)).rejects.toBe(down);
	}, 60_000);

	it('an unattributed send without a step is an error without a step', async () => {
		const report = await plan(capture([tx(A, T1)], { unattributed: ['eth_sendRawTransaction'] }));

		expect(report.errors.length).toBe(1);
		expect(report.errors[0].step).toBeUndefined();
		expect(report.errors[0].detail).toContain('eth_sendRawTransaction');
	}, 60_000);

	it('another Safe is numbered from its own nonce and ignores --safe-nonce and --safe-multisend', async () => {
		const b = await deploySafe(chain.url, {
			owners: owners.map((o) => o.address),
			threshold: 2,
			saltNonce: 77n,
		});
		const chainB = await createChainReader(chain.url);

		const report = await plan(
			capture([tx(A, T1), tx(b, T1), tx(b, T2)]),
			{ nonce: 5n, multiSend: NO_CODE },
			chainB,
		);

		expect(report.errors).toEqual([]);
		const [first, second] = batches(report);
		expect([first.safe, first.nonce]).toEqual([A, '5']);
		expect([second.safe, second.nonce, second.tx.to]).toEqual([b, '0', CANONICAL_141]);
		expect(report.safes.map((s) => [s.address, s.multiSend])).toEqual([
			[A, null],
			[b, CANONICAL_141],
		]);
	}, 60_000);

	it('reports every field of the Safe, the batch and the signatures, and hands Safe the same transaction', async () => {
		const c = await deploySafe(chain.url, {
			owners: owners.map((o) => o.address),
			threshold: 2,
			saltNonce: 91n,
		});
		const call: CapturedTx = { ...tx(c, T1, '0x1234'), value: 5n };
		const real = toSafeTx([call], CANONICAL_141, 3n);
		const hashes = safeTxHashes({ chainId: CHAIN_ID, safe: c, tx: real });
		const otherHash = safeTxHashes({
			chainId: CHAIN_ID,
			safe: c,
			tx: toSafeTx([call], CANONICAL_141, 9n),
		}).safeTxHash;
		const wallet = viem.createWalletClient({ account: owners[2], transport: viem.http(chain.url) });
		const approveTx = await wallet.writeContract({
			chain: null,
			address: c,
			abi: APPROVE,
			functionName: 'approveHash',
			args: [hashes.safeTxHash],
		});
		await viem
			.createPublicClient({ transport: viem.http(chain.url) })
			.waitForTransactionReceipt({ hash: approveTx });
		const head = await createChainReader(chain.url);
		const chainNonce3: typeof head = {
			...head,
			call: async (a, fn, args) => (fn.name === 'nonce' ? 3n : head.call(a, fn, args)),
		};
		const safeC = (await probeSafe(chainNonce3, c)) as SafeInfo;
		const seen: unknown[][] = [];
		const spy: typeof head = {
			...head,
			call: async (a, fn, args) => {
				if (fn.name === 'encodeTransactionData') seen.push(args);
				return head.call(a, fn, args);
			},
		};
		const sig = await signSafeTx(owners[0], { chainId: CHAIN_ID, safe: c, tx: real });
		const stray = await ethSignSafeTx(owners[1], otherHash);

		const report = await planSafe({
			reader: spy,
			chainId: CHAIN_ID,
			capture: capture([call]),
			safe: safeC,
			recordState: {},
			partialRecord: false,
			signatures: new Map([
				[hashes.safeTxHash.toLowerCase(), sig],
				[otherHash.toLowerCase(), stray],
			]),
		});

		expect(report.errors).toEqual([]);
		expect(report.safes).toEqual([
			{
				address: c,
				version: '1.4.1',
				threshold: 2,
				owners: owners.map((o) => o.address),
				nonce: '3',
				multiSend: null,
			},
		]);
		const [b] = batches(report);
		expect(b.domainHash).toBe(hashes.domainHash);
		expect(b.messageHash).toBe(hashes.messageHash);
		expect(b.domainHash).not.toBe(b.messageHash);
		expect(b.tx).toEqual({
			to: T1,
			value: '5',
			data: '0x1234',
			operation: 0,
			safeTxGas: '0',
			baseGas: '0',
			gasPrice: '0',
			gasToken: viem.zeroAddress,
			refundReceiver: viem.zeroAddress,
			nonce: '3',
		});
		expect(b.calls[0].value).toBe('5');
		expect(b.approvedOnChain).toEqual([owners[2].address]);
		expect(b.confirmations).toBe(2);
		expect(report.unknownSignatures).toEqual([
			expect.objectContaining({
				kind: 'eth_sign',
				signer: owners[1].address,
				safeTxHash: otherHash.toLowerCase(),
			}),
		]);
		expect(seen).toEqual([
			[T1, 5n, '0x1234', 0, 0n, 0n, 0n, viem.zeroAddress, viem.zeroAddress, 3n],
		]);
	}, 60_000);

	it('decodes a call whose state address is lower case, and canonicalizes address, array and bytes arguments', async () => {
		const abi = viem.parseAbi([
			'function many(address a, address[] list, bytes32 id, bytes raw, uint256 n)',
		]);
		const X = viem.getAddress('0x000000000000000000000000000000000000dead');
		const addr = '0x00000000000000000000000000000000000000ab';
		const data = viem.encodeFunctionData({
			abi,
			functionName: 'many',
			args: [addr, [addr], `0x${'AB'.repeat(32)}`, '0xABCD', 12n],
		});
		const cap = capture([{ ...tx(A, X, data), value: 5n }], {
			state: {
				'deploy.x': {
					version: 1,
					hash: null,
					artifacts: { contracts: { x: { address: X.toLowerCase(), abi } } },
				},
			} as unknown as DeploymentState,
		});

		const report = await plan(cap);

		const [b] = batches(report);
		expect(b.calls[0].func).toBe('many');
		expect(b.calls[0].args).toEqual([
			viem.getAddress(addr),
			[viem.getAddress(addr)],
			`0x${'ab'.repeat(32)}`,
			'0xabcd',
			'12',
		]);
		expect(b.calls[0].value).toBe('5');
		expect(b.tx.value).toBe('5');
	}, 60_000);
});
