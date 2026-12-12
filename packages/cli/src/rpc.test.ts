import http from 'node:http';
import net from 'node:net';
import type * as viem from 'viem';
import { checkAnvilVersion, MIN_ANVIL_VERSION, providerProxyHandler } from './rpc';

jest.mock('./helpers');

const V1_10_NO_TIMESTAMP =
	'anvil Version: 1.10.0\nCommit SHA: 083e22994195d6a7e3ad3104d0b57f478c9b9062\nBuild Profile: build\n';
const V1_10_FULL =
	'anvil Version: 1.10.0\nCommit SHA: 083e22994195d6a7e3ad3104d0b57f478c9b9062\nBuild Timestamp: 2026-11-19T15:37:35.100584945Z (1795102655)\nBuild Profile: build\n';
const V1_0_STABLE =
	'anvil Version: 1.0.0-stable\nCommit SHA: 1234567\nBuild Timestamp: 2025-02-13T10:00:00.000000000Z (1739440800)\nBuild Profile: maxperf\n';
const V1_3_NIGHTLY = 'anvil Version: 1.3.5-nightly\nCommit SHA: abcdef0\nBuild Profile: maxperf\n';
const V0_3_NIGHTLY =
	'anvil Version: 0.3.0-nightly\nCommit SHA: abcdef0\nBuild Timestamp: 2024-12-01T00:00:00.000000000Z (1733011200)\nBuild Profile: maxperf\n';
const LEGACY_0_2 = 'anvil 0.2.0 (5be158b 2023-06-04T00:16:13.123456789Z)\n';

describe('checkAnvilVersion', () => {
	it('has a 1.0.0 minimum', () => {
		expect(MIN_ANVIL_VERSION).toBe('1.0.0');
	});

	it.each([
		['1.10.0 without a timestamp', V1_10_NO_TIMESTAMP],
		['1.10.0 with a timestamp', V1_10_FULL],
		['1.0.0-stable', V1_0_STABLE],
		['1.3.5-nightly', V1_3_NIGHTLY],
	])('accepts %s', (_name, output) => {
		expect(() => checkAnvilVersion(output)).not.toThrow();
	});

	it('rejects 0.3.0-nightly with the version it read', () => {
		expect(() => checkAnvilVersion(V0_3_NIGHTLY)).toThrow(
			"anvil 0.3.0 is older than the minimum supported version 1.0.0. Please run 'foundryup' to update.",
		);
	});

	it('rejects the legacy one-line output of anvil 0.2.0', () => {
		expect(() => checkAnvilVersion(LEGACY_0_2)).toThrow(
			'anvil 0.2.0 is older than the minimum supported version 1.0.0',
		);
	});

	it('reports an empty output as unreadable', () => {
		expect(() => checkAnvilVersion('')).toThrow('Could not read the anvil version');
		expect(() => checkAnvilVersion('')).not.toThrow(TypeError);
	});

	it('quotes the first line of an output it cannot parse', () => {
		expect(() => checkAnvilVersion('bash: anvil: command not found\n')).toThrow(
			'output: "bash: anvil: command not found"',
		);
		expect(() => checkAnvilVersion('bash: anvil: command not found\n')).not.toThrow(TypeError);
	});
});

describe('versionCheck', () => {
	// _.once keeps its latch at module level, so each test loads a fresh copy of rpc and helpers.
	function loadVersionCheck() {
		let loaded!: { versionCheck: () => Promise<void>; execPromise: jest.Mock };
		jest.isolateModules(() => {
			const rpc = jest.requireActual<typeof import('./rpc')>('./rpc');
			const helpers = jest.requireMock<typeof import('./helpers')>('./helpers');
			loaded = { versionCheck: rpc.versionCheck, execPromise: jest.mocked(helpers.execPromise) };
		});
		return loaded;
	}

	it('rejects when anvil --version reports a version below the minimum', async () => {
		const { versionCheck, execPromise } = loadVersionCheck();
		execPromise.mockResolvedValue(V0_3_NIGHTLY);

		await expect(versionCheck()).rejects.toThrow(
			"anvil 0.3.0 is older than the minimum supported version 1.0.0. Please run 'foundryup' to update.",
		);
		expect(execPromise).toHaveBeenCalledWith('anvil --version');
	});

	it('resolves when anvil --version reports a supported version', async () => {
		const { versionCheck, execPromise } = loadVersionCheck();
		execPromise.mockResolvedValue(V1_10_FULL);

		await expect(versionCheck()).resolves.toBeUndefined();
		expect(execPromise).toHaveBeenCalledWith('anvil --version');
	});
});

describe('providerProxyHandler', () => {
	const fake = {
		request: jest.fn(async (r: { method: string; params?: unknown }) => {
			if (r.method === 'fail') throw Object.assign(new Error('boom'), { code: -32000 });
			// JSON.stringify throws on a cycle: the answer cannot be written
			if (r.method === 'cycle') {
				const loop: Record<string, unknown> = {};
				loop.self = loop;
				return loop;
			}
			return `${r.method}:${JSON.stringify(r.params ?? [])}`;
		}),
	};
	const single = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';
	let server: http.Server;
	let url: string;
	const rejections: unknown[] = [];
	const pending = new Set<http.IncomingMessage>();

	beforeAll(async () => {
		const handle = providerProxyHandler(fake as unknown as viem.Client);
		// the handler runs as an async listener: a rejection of its promise is an unhandled one in production
		server = http.createServer((req, res) => {
			pending.add(req);
			handle(req, res)
				.catch((err) => rejections.push(err))
				.finally(() => pending.delete(req));
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	});

	beforeEach(() => {
		fake.request.mockClear();
		rejections.length = 0;
	});

	function post(body?: string, method = 'POST') {
		return fetch(url, { method, body, signal: AbortSignal.timeout(5000) });
	}

	async function expectStillServing() {
		const res = await post(single);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ jsonrpc: '2.0', result: 'eth_chainId:[]', id: 1 });
	}

	it('answers a single request as before', async () => {
		const res = await post(single);

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('application/json');
		expect(await res.json()).toEqual({ jsonrpc: '2.0', result: 'eth_chainId:[]', id: 1 });
		expect(fake.request).toHaveBeenCalledWith({
			jsonrpc: '2.0',
			id: 1,
			method: 'eth_chainId',
			params: [],
		});
	});

	it('answers a failing single request with 400 and its error, as before', async () => {
		const res = await post('{"jsonrpc":"2.0","id":2,"method":"fail"}');
		const body = await res.json();

		expect(res.status).toBe(400);
		expect(body.id).toBe(2);
		expect(body.error).toMatchObject({ code: -32000 });
	});

	it('answers an empty body with 400 and keeps serving', async () => {
		for (const res of [await post(undefined, 'GET'), await post('')]) {
			expect(res.status).toBe(400);
			expect(res.headers.get('content-type')).toBe('application/json');
			expect(await res.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
		}
		expect(fake.request).not.toHaveBeenCalled();
		await expectStillServing();
	});

	it('answers a body that is not JSON with 400 and keeps serving', async () => {
		const res = await post('{"id":');

		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ id: null, error: { code: -32700 } });
		await expectStillServing();
	});

	it('answers a body of null, 42 or [] with 400 and keeps serving', async () => {
		for (const body of ['null', '42', '[]']) {
			const res = await post(body);
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({
				jsonrpc: '2.0',
				id: null,
				error: { code: -32600, message: 'Invalid Request' },
			});
		}
		expect(fake.request).not.toHaveBeenCalled();
		await expectStillServing();
	});

	it('answers a batch with one answer per request, in order', async () => {
		const res = await post(
			'[{"jsonrpc":"2.0","id":1,"method":"a"},{"jsonrpc":"2.0","id":2,"method":"fail"},7]',
		);
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body).toHaveLength(3);
		expect(body[0]).toEqual({ jsonrpc: '2.0', id: 1, result: 'a:[]' });
		expect(body[1].id).toBe(2);
		expect(body[1].error).toMatchObject({ code: -32000 });
		expect(body[2]).toMatchObject({ id: null, error: { code: -32600 } });
		expect(fake.request).toHaveBeenCalledTimes(2);
	});

	it('closes the connection when an answer cannot be written, and keeps serving', async () => {
		const err = await post('{"jsonrpc":"2.0","id":3,"method":"cycle"}').catch((e) => e);

		// the socket is closed on the client, not left open until its own timeout
		expect(err.name).toBe('TypeError');
		expect(err.message).toBe('fetch failed');
		expect(fake.request).toHaveBeenCalledTimes(1);
		expect(rejections).toEqual([]);
		await expectStillServing();
	});

	it('survives a client that disconnects mid-body', async () => {
		const closed = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('the server kept the socket open')), 5000);
			const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1', () => {
				socket.write(
					'POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"id":',
					() => socket.destroy(),
				);
			});
			socket.on('error', () => undefined);
			socket.on('close', () => {
				clearTimeout(timer);
				resolve();
			});
		});
		await closed;
		await expectStillServing();
		// a handler that never settles leaks the request; bounded wait for it
		const deadline = Date.now() + 5000;
		while (pending.size > 0 && Date.now() < deadline) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		expect(pending.size).toBe(0);

		// the server still answers, and the aborted request never reached the provider
		expect(rejections).toEqual([]);
		expect(fake.request).toHaveBeenCalledTimes(1);
	});
});
