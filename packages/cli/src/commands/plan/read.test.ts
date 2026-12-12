import * as http from 'node:http';
import * as viem from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CannonRpcNode, runRpc } from '../../rpc';
import fixture from './__fixtures__/PlanFixture.json';
import {
	countTransportFailures,
	createChainReader,
	isTransportError,
	PinnedChain,
	RPC_RETRY,
} from './read';

const CHAIN_ID = 13370;
// anvil's well-known first dev key: test-only, used by this test and never by production code
const TEST_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

describe('createChainReader', () => {
	let node: CannonRpcNode;
	let url: string;
	const account = privateKeyToAccount(TEST_KEY);
	// receipt waits poll every 50 ms: viem leaves the last poll's timer running after a receipt resolves, and at the
	// 4 s default that timer keeps the jest worker alive past teardown
	let wallet: viem.WalletClient<viem.Transport, viem.Chain, typeof account>;
	let pub: viem.PublicClient<viem.Transport, viem.Chain>;
	const abi = fixture.abi as viem.Abi;
	let address: viem.Address;
	let deployHash: viem.Hex;

	const send = async (functionName: string, args: unknown[]) => {
		const hash = await wallet.writeContract({ address, abi, functionName, args });
		await pub.waitForTransactionReceipt({ hash });
		return hash;
	};

	beforeAll(async () => {
		// port 0: anvil picks a free port, so a run never collides with a stray node of an earlier one
		node = await runRpc({ port: 0, chainId: CHAIN_ID });
		url = node.host;
		const chain = viem.defineChain({
			id: CHAIN_ID,
			name: 'local',
			nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
			rpcUrls: { default: { http: [url] } },
		});
		wallet = viem.createWalletClient({
			account,
			chain,
			transport: viem.http(url),
			pollingInterval: 50,
		});
		// cacheTime 0: a receipt wait can cache the head polled before anvil mined the block, and getBlockNumber returned it
		pub = viem.createPublicClient({
			chain,
			transport: viem.http(url),
			pollingInterval: 50,
			cacheTime: 0,
		});
		deployHash = await wallet.deployContract({
			abi,
			bytecode: fixture.bytecode as viem.Hex,
			args: [account.address],
		});
		address = (await pub.waitForTransactionReceipt({ hash: deployHash })).contractAddress!;
	}, 60000);

	afterAll(async () => {
		if (!node) return;
		const exited = new Promise((resolve) => node.once('exit', resolve));
		node.kill('SIGTERM');
		await exited;
	});

	const getValue = abi.find(
		(f) => f.type === 'function' && f.name === 'getValue',
	) as viem.AbiFunction;

	it('reports the chain id of the node it reads, through the same client', async () => {
		const created = jest.spyOn(viem, 'createPublicClient');
		const reader = await createChainReader(url);
		expect(reader.chainId).toBe(CHAIN_ID);
		expect(created).toHaveBeenCalledTimes(1);
		created.mockRestore();
	});

	it('reads at the block resolved at creation, not at the head', async () => {
		await send('setValue', [1n]);
		const reader = await createChainReader(url);
		await send('setValue', [2n]);
		expect(await reader.call(address, getValue, [])).toBe(1n);
		expect(await pub.readContract({ address, abi, functionName: 'getValue' })).toBe(2n);
		expect(reader.blockNumber).toBe((await pub.getBlockNumber()) - 1n);
	});

	it('honours an explicit block', async () => {
		const reader = await createChainReader(url, { block: await pub.getBlockNumber() });
		expect(await reader.call(address, getValue, [])).toBe(2n);
		const earlier = await createChainReader(url, { block: reader.blockNumber - 1n });
		expect(await earlier.call(address, getValue, [])).toBe(1n);
	});

	it('refuses a block above the chain head', async () => {
		const head = await pub.getBlockNumber();
		await expect(createChainReader(url, { block: head + 100n })).rejects.toThrow(
			`block ${head + 100n} is above the chain head (${head})`,
		);
		expect((await createChainReader(url, { block: head })).blockNumber).toBe(head);
	});

	it('getCode returns the runtime code, and undefined where there is none', async () => {
		const reader = await createChainReader(url);
		expect(await reader.getCode(address)).toBe(fixture.deployedBytecode);
		expect(await reader.getCode(account.address)).toBeUndefined();
	});

	it('getBlockTimestamp reads the timestamp of the pinned block', async () => {
		const earlier = await createChainReader(url, { block: 1n });
		const head = await pub.getBlockNumber();
		const latest = await createChainReader(url, { block: head });
		const timestampAt = async (blockNumber: bigint) =>
			(await pub.getBlock({ blockNumber })).timestamp;

		expect(await earlier.getBlockTimestamp()).toBe(await timestampAt(1n));
		expect(await latest.getBlockTimestamp()).toBe(await timestampAt(head));
		expect(await earlier.getBlockTimestamp()).toBeLessThanOrEqual(await latest.getBlockTimestamp());
	});

	it('getTransaction returns the target and input', async () => {
		const hash = await send('setValue', [3n]);
		const reader = await createChainReader(url);
		const tx = await reader.getTransaction(hash);
		expect(tx.to).toBe(address);
		expect(tx.input).toBe(viem.encodeFunctionData({ abi, functionName: 'setValue', args: [3n] }));
		const deploy = await reader.getTransaction(deployHash);
		expect(deploy.to).toBeNull();
	});
});

describe('transport failures', () => {
	const ADDR = '0x0000000000000000000000000000000000000001';
	const http429 = () => new viem.HttpRequestError({ url: 'http://rpc.invalid', status: 429 });
	const reverted = () => new viem.ContractFunctionRevertedError({ abi: [], functionName: 'value' });

	it('classifies RPC transport failures, also wrapped by readContract, and nothing else', () => {
		expect(isTransportError(http429())).toBe(true);
		expect(isTransportError(new viem.TimeoutError({ body: {}, url: 'http://rpc.invalid' }))).toBe(
			true,
		);
		expect(isTransportError(new viem.LimitExceededRpcError(new Error('limit')))).toBe(true);
		// the wrapping readContract does: ContractFunctionExecutionError -> CallExecutionError -> transport error
		expect(
			isTransportError(
				new viem.ContractFunctionExecutionError(new viem.CallExecutionError(http429(), {}), {
					abi: [],
					functionName: 'value',
				}),
			),
		).toBe(true);
		expect(isTransportError(reverted())).toBe(false);
		expect(
			isTransportError(
				new viem.ContractFunctionExecutionError(reverted(), { abi: [], functionName: 'value' }),
			),
		).toBe(false);
		expect(isTransportError(new Error('the hint said no'))).toBe(false);
		expect(isTransportError('a string')).toBe(false);
	});

	it.each([
		'HttpRequestError',
		'TimeoutError',
		'WebSocketRequestError',
		'SocketClosedError',
		'LimitExceededRpcError',
	])('takes an error named %s for a transport failure, whichever copy of viem threw it', (name) => {
		expect(isTransportError(Object.assign(new Error('x'), { name }))).toBe(true);
	});

	it.each([429, -32005])(
		'takes a numeric code %s for a transport failure and -32603 or 3 for none',
		(code) => {
			expect(isTransportError(Object.assign(new Error('x'), { code }))).toBe(true);
			expect(isTransportError(Object.assign(new Error('x'), { cause: { code } }))).toBe(true);
			expect(isTransportError(Object.assign(new Error('x'), { code: -32603 }))).toBe(false);
			expect(isTransportError(Object.assign(new Error('x'), { code: 3 }))).toBe(false);
		},
	);

	it('counts reads that failed on the transport and rethrows the same error', async () => {
		const boom = http429();
		const fake: PinnedChain = {
			chainId: 1,
			blockNumber: 7n,
			call: () => Promise.reject(boom),
			getCode: () => Promise.reject(reverted()),
			getTransaction: () => Promise.reject(boom),
			getBlockTimestamp: () => Promise.reject(boom),
		};
		const counted = countTransportFailures(fake);
		await expect(counted.call(ADDR, {} as viem.AbiFunction, [])).rejects.toBe(boom);
		await expect(counted.getCode(ADDR)).rejects.toBeInstanceOf(viem.ContractFunctionRevertedError);
		await expect(counted.getTransaction('0x01')).rejects.toBe(boom);
		await expect(counted.getBlockTimestamp()).rejects.toBe(boom);
		expect([counted.chainId, counted.blockNumber, counted.transportFailures()]).toEqual([1, 7n, 3]);
	});
});

describe('retries against a rate-limited RPC', () => {
	// the longest 429 window measured on the public RPC of the target network, 2026-12-05 (OSS-21)
	const MEASURED_429_WINDOW_MS = 1327;

	// HTTP 429 (no Retry-After) for windowMs after the first request, then eth_chainId 0x343a and eth_blockNumber 0x10,
	// for a single request and for a batch (array body, array reply)
	const rateLimitedRpc = async (
		windowMs: number,
	): Promise<{ url: string; close(): Promise<void> }> => {
		let firstAt: number | undefined;
		const answer = (r: { id: number; method: string }) => ({
			jsonrpc: '2.0',
			id: r.id,
			result: r.method === 'eth_chainId' ? '0x343a' : '0x10',
		});
		const server = http.createServer((req, res) => {
			let body = '';
			req.on('data', (c) => (body += c));
			req.on('end', () => {
				// a local tool probing new ports sends GET / without a body: it neither opens the window nor reaches JSON.parse
				if (!body) return void res.writeHead(400).end();
				firstAt ??= Date.now();
				if (Date.now() - firstAt < windowMs) {
					res.writeHead(429, { 'content-type': 'application/json' });
					res.end(
						'{"jsonrpc":"2.0","id":null,"error":{"code":-32005,"message":"Rate limit exceeded"}}',
					);
					return;
				}
				const parsed = JSON.parse(body);
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as { port: number };
		return {
			url: `http://127.0.0.1:${port}`,
			close: () => new Promise<void>((resolve) => server.close(() => resolve())),
		};
	};

	it('the retry budget outlasts the measured 429 window with a margin', () => {
		const waits = Array.from(
			{ length: RPC_RETRY.retryCount },
			(_, i) => (1 << i) * RPC_RETRY.retryDelay,
		);
		expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1.5 * MEASURED_429_WINDOW_MS);
	});

	it(
		'createChainReader rides out a 429 window as long as the measured one',
		async () => {
			const { url, close } = await rateLimitedRpc(MEASURED_429_WINDOW_MS);
			try {
				const reader = await createChainReader(url);
				expect([reader.chainId, reader.blockNumber]).toEqual([13370, 16n]);
			} finally {
				await close();
			}
		},
		MEASURED_429_WINDOW_MS + 20_000,
	);
});
