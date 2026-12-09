import type { ChainBuilderRuntime } from '@usecannon/builder';
import type * as viem from 'viem';

/**
 * One call of a batch as the builder reads it: the fields that differ between the calls of one transaction. The
 * rest of the transaction and of its receipt (block, gas, `transactionHash`) is the real one.
 */
export interface CallView {
	/** the transaction that executed the batch, the same for every call of it */
	txHash: viem.Hex;
	/** the Safe or the timelock that made the call */
	from: viem.Address;
	to: viem.Address;
	input: viem.Hex;
	/** the logs of this call alone */
	logs: viem.Log[];
}

/**
 * A runtime that serves the builder one call of a batch as if it were its own transaction. Every call of a batch has
 * the hash of the transaction that executed it, and the builder reads the calls of a step by hash: `invoke` decodes
 * every log of the receipt, `deploy` derives its CREATE2 address from `to` and `input`. On the hash of `views` the
 * provider answers `getTransaction` and `getTransactionReceipt` with the real object whose call fields are replaced,
 * in the order of `views`, a cursor for each method. Every other hash and method goes to the real provider, every
 * other property to the real runtime.
 */
export function viewRuntime(
	runtime: ChainBuilderRuntime,
	views: CallView[],
	step: string,
): ChainBuilderRuntime {
	const hashes = new Set(views.map((v) => v.txHash.toLowerCase()));
	const cursors = { getTransaction: 0, getTransactionReceipt: 0 };

	const next = (method: keyof typeof cursors): CallView => {
		const view = views[cursors[method]++];
		if (!view) {
			throw new Error(
				`import-safe: the builder asked step ${step} for more transactions than its ${views.length} calls`,
			);
		}
		return view;
	};
	const isView = (args: unknown[]) => {
		const hash = (args[0] as { hash?: string } | undefined)?.hash;
		return typeof hash === 'string' && hashes.has(hash.toLowerCase());
	};

	const provider = new Proxy(runtime.provider, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver);
			if (typeof value !== 'function') return value;
			if (prop === 'getTransaction') {
				return async (...args: unknown[]) => {
					if (!isView(args)) return value.apply(target, args);
					const view = next('getTransaction');
					const txn = await value.apply(target, args);
					return { ...txn, from: view.from, to: view.to, input: view.input };
				};
			}
			if (prop === 'getTransactionReceipt') {
				return async (...args: unknown[]) => {
					if (!isView(args)) return value.apply(target, args);
					const view = next('getTransactionReceipt');
					const receipt = await value.apply(target, args);
					return {
						...receipt,
						from: view.from,
						to: view.to,
						logs: view.logs,
						contractAddress: null,
					};
				};
			}
			return value.bind(target);
		},
	});

	return new Proxy(runtime, {
		get(target, prop) {
			if (prop === 'provider') return provider;
			const value = Reflect.get(target, prop, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
}
