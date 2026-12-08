import * as viem from 'viem';
import type { PlanCommandOptions } from './command';

/** A `cannon plan` option value that counts something: a non-negative safe integer, else a one-line error naming it. */
function nonNegativeInteger(flag: string, value: string): number {
	const n = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(n)) {
		throw new Error(`${flag} must be a non-negative integer, got "${value}"`);
	}
	return n;
}

/** A `cannon plan` option value that is an address, checksummed, else a one-line error naming the flag. */
function planAddress(flag: string, value: string | undefined): viem.Address | undefined {
	if (value === undefined) return undefined;
	if (!viem.isAddress(value)) throw new Error(`${flag} must be an address, got "${value}"`);
	return viem.getAddress(value);
}

/** A `cannon plan` option value that is 32 bytes of hex, lower-cased, else a one-line error naming the flag. */
function planSalt(flag: string, value: string | undefined): viem.Hex | undefined {
	if (value === undefined) return undefined;
	if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
		throw new Error(`${flag} must be 32 bytes of hex (0x + 64 hex digits), got "${value}"`);
	}
	return value.toLowerCase() as viem.Hex;
}

/** The options of `cannon plan` as commander hands them over, parsed and checked: a bad value is a one-line error. */
export function planCommandOptions(
	packageRef: string,
	options: Record<string, unknown>,
): PlanCommandOptions {
	const o = options as Record<string, string | undefined>;
	if (!o.rpcUrl)
		throw new Error('--rpc-url is required: cannon plan reads the chain it checks against');
	const block = o.block !== undefined ? BigInt(nonNegativeInteger('--block', o.block)) : undefined;
	const depth = o.depth !== undefined ? nonNegativeInteger('--depth', o.depth) : undefined;
	const chainId = o.chainId !== undefined ? nonNegativeInteger('--chain-id', o.chainId) : undefined;
	const safe = planAddress('--safe', o.safe);
	const safeMultisend = planAddress('--safe-multisend', o.safeMultisend);
	const timelock = planAddress('--timelock', o.timelock);
	const timelockSalt = planSalt('--timelock-salt', o.timelockSalt);
	const safeNonce =
		o.safeNonce !== undefined ? BigInt(nonNegativeInteger('--safe-nonce', o.safeNonce)) : undefined;

	return {
		packageRef,
		chainId,
		rpcUrl: o.rpcUrl,
		cannonfile: o.cannonfile,
		hints: o.hints,
		block,
		depth,
		bytecode: (options.bytecode as boolean | undefined) !== false,
		out: o.out,
		json: Boolean(options.json),
		anchors: o.anchors,
		safe,
		safeNonce,
		safeSignatures: o.safeSignatures,
		safeMultisend,
		timelock,
		timelockSalt,
	};
}
