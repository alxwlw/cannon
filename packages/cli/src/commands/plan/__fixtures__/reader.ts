import * as viem from 'viem';
import { ChainReader } from '../read';

export interface FakeChain {
	/** callKey(...) -> value; a value that is an Error is thrown */
	values?: Record<string, unknown>;
	txns?: Record<string, { to: viem.Address | null; input: viem.Hex }>;
	code?: Record<string, viem.Hex>;
	blockNumber?: bigint; // 10n by default
	blockTimestamp?: bigint; // 1000n by default
}

/** `${address}|${fn}|${JSON of args, a bigint as its decimal string}` */
export function callKey(address: string, fn: string, args: readonly unknown[]): string {
	return `${address}|${fn}|${JSON.stringify(args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`;
}

export interface FakeCall {
	key: string;
	address: viem.Address;
	fn: viem.AbiFunction;
	args: unknown[];
}

/**
 * An in-memory reader. A missing value throws like a reverted call: message `call reverted: <key>\n…`, shortMessage
 * `reverted: <key>`; a missing transaction throws `transaction not found`; a missing code is undefined. `calls` logs
 * every call.
 */
export function fakeReader(chain: FakeChain = {}): ChainReader & { calls: FakeCall[] } {
	const calls: FakeCall[] = [];
	return {
		calls,
		blockNumber: chain.blockNumber ?? 10n,
		async call(address, fn, args) {
			const key = callKey(address, fn.name, args);
			calls.push({ key, address, fn, args });
			const values = chain.values ?? {};
			if (!(key in values)) {
				throw Object.assign(new Error(`call reverted: ${key}\nsecond line`), {
					shortMessage: `reverted: ${key}`,
				});
			}
			const value = values[key];
			if (value instanceof Error) throw value;
			return value;
		},
		async getCode(address) {
			return chain.code?.[address];
		},
		async getTransaction(hash) {
			const tx = chain.txns?.[hash];
			if (!tx) throw new Error('transaction not found');
			return tx;
		},
		async getBlockTimestamp() {
			return chain.blockTimestamp ?? 1000n;
		},
	};
}
