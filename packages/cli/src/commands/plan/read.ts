import * as viem from 'viem';

/**
 * How every check and hint reads the chain: read-only, and pinned to one block so a whole report describes one
 * state.
 */
export interface ChainReader {
	readonly blockNumber: bigint;
	call(address: viem.Address, fn: viem.AbiFunction, args: unknown[]): Promise<unknown>;
	getCode(address: viem.Address): Promise<viem.Hex | undefined>;
	getTransaction(hash: viem.Hex): Promise<{ to: viem.Address | null; input: viem.Hex }>;
	/** The timestamp of the pinned block. */
	getBlockTimestamp(): Promise<bigint>;
}

/** A reader that also says which chain it reads, asked of the same client that reads. */
export interface PinnedChain extends ChainReader {
	readonly chainId: number;
}

// outlasts the longest 429 window measured on the target network's public RPC with a 1.5x margin (OSS-21)
export const RPC_RETRY = { retryCount: 4, retryDelay: 150 } as const;

export async function createChainReader(
	rpcUrl: string,
	opts: { block?: bigint } = {},
): Promise<PinnedChain> {
	const client = viem.createPublicClient({
		transport: viem.http(rpcUrl, {
			batch: { batchSize: 40, wait: 20 },
			...RPC_RETRY,
			timeout: 60000,
		}),
	});
	const [chainId, head] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
	if (opts.block !== undefined && opts.block > head) {
		throw new Error(`block ${opts.block} is above the chain head (${head})`);
	}
	const blockNumber = opts.block ?? head;

	return {
		chainId,
		blockNumber,
		call: (address, fn, args) =>
			client.readContract({
				address,
				abi: [fn],
				functionName: fn.name,
				args,
				blockNumber,
			}) as Promise<unknown>,
		async getCode(address) {
			const code = await client.getCode({ address, blockNumber });
			return code && code !== '0x' ? code : undefined;
		},
		async getTransaction(hash) {
			const tx = await client.getTransaction({ hash });
			return { to: tx.to ?? null, input: tx.input };
		},
		async getBlockTimestamp() {
			return (await client.getBlock({ blockNumber })).timestamp;
		},
	};
}

const TRANSPORT_ERROR_NAMES = new Set([
	'HttpRequestError',
	'TimeoutError',
	'WebSocketRequestError',
	'SocketClosedError',
	'LimitExceededRpcError',
]);
const TRANSPORT_ERROR_CODES = new Set([429, -32005]);
const MAX_CAUSE_DEPTH = 10;

/**
 * Whether a read failed on the RPC transport (HTTP error, timeout, rate limit) rather than on what the contract
 * answered. Looks through the `cause` chain that viem wraps around the failure; matches by `name` because the
 * workspace may hold more than one copy of viem, so `instanceof` would miss.
 */
export function isTransportError(e: unknown): boolean {
	let current: unknown = e;
	for (
		let depth = 0;
		depth < MAX_CAUSE_DEPTH && typeof current === 'object' && current !== null;
		depth++
	) {
		const { name, code, cause } = current as { name?: unknown; code?: unknown; cause?: unknown };
		if (typeof name === 'string' && TRANSPORT_ERROR_NAMES.has(name)) return true;
		if (typeof code === 'number' && TRANSPORT_ERROR_CODES.has(code)) return true;
		current = cause;
	}
	return false;
}

/** The same reader, counting the reads that failed on the transport; the error itself is rethrown untouched. */
export function countTransportFailures(
	reader: PinnedChain,
): PinnedChain & { transportFailures(): number } {
	let failures = 0;
	const counted = async <T>(read: Promise<T>): Promise<T> => {
		try {
			return await read;
		} catch (e) {
			if (isTransportError(e)) failures++;
			throw e;
		}
	};
	return {
		chainId: reader.chainId,
		blockNumber: reader.blockNumber,
		call: (address, fn, args) => counted(reader.call(address, fn, args)),
		getCode: (address) => counted(reader.getCode(address)),
		getTransaction: (hash) => counted(reader.getTransaction(hash)),
		getBlockTimestamp: () => counted(reader.getBlockTimestamp()),
		transportFailures: () => failures,
	};
}
