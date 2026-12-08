import type { DeploymentState } from '@usecannon/builder';
import * as viem from 'viem';
import { ChainReader, isTransportError } from '../read';
import { TIMELOCK_ABI } from './abi';
import type { CapturedTx, TimelockState } from './types';

export interface TimelockInfo {
	address: viem.Address;
	minDelay: bigint;
	proposerRole: viem.Hex;
	executorRole: viem.Hex;
	/** `hasRole(EXECUTOR_ROLE, address(0))`: anyone may execute */
	openExecutor: boolean;
}

export interface TimelockOperation {
	targets: viem.Address[];
	values: bigint[];
	payloads: viem.Hex[];
	predecessor: viem.Hex;
	salt: viem.Hex;
}

const BATCH_PARAMS = [
	{ type: 'address[]' },
	{ type: 'uint256[]' },
	{ type: 'bytes[]' },
	{ type: 'bytes32' },
	{ type: 'bytes32' },
] as const;

function timelockFn(name: string): viem.AbiFunction {
	const fn = TIMELOCK_ABI.find((f) => f.type === 'function' && f.name === name);
	if (!fn) throw new Error(`no ${name} in TIMELOCK_ABI`);
	return fn as viem.AbiFunction;
}

/**
 * `null`: no code, or `getMinDelay()`, `PROPOSER_ROLE()` or `EXECUTOR_ROLE()` fails without a transport error.
 * Throws on a transport error.
 */
export async function probeTimelock(
	reader: ChainReader,
	address: viem.Address,
): Promise<TimelockInfo | null> {
	if (!(await reader.getCode(address))) return null;
	let minDelay: unknown;
	let proposerRole: unknown;
	let executorRole: unknown;
	try {
		[minDelay, proposerRole, executorRole] = await Promise.all([
			reader.call(address, timelockFn('getMinDelay'), []),
			reader.call(address, timelockFn('PROPOSER_ROLE'), []),
			reader.call(address, timelockFn('EXECUTOR_ROLE'), []),
		]);
	} catch (e) {
		if (isTransportError(e)) throw e;
		return null;
	}
	const openExecutor = (await reader.call(address, timelockFn('hasRole'), [
		executorRole,
		viem.zeroAddress,
	])) as boolean;
	return {
		address,
		minDelay: minDelay as bigint,
		proposerRole: proposerRole as viem.Hex,
		executorRole: executorRole as viem.Hex,
		openExecutor,
	};
}

/** `hasRole(role, account)` of the timelock. */
export async function hasRole(
	reader: ChainReader,
	timelock: viem.Address,
	role: viem.Hex,
	account: viem.Address,
): Promise<boolean> {
	return (await reader.call(timelock, timelockFn('hasRole'), [role, account])) as boolean;
}

/** The calls in order as the arrays of `scheduleBatch`; `predecessor` is zero. Throws on a contract creation. */
export function operationOf(calls: CapturedTx[], salt: viem.Hex): TimelockOperation {
	return {
		targets: calls.map((c) => {
			if (c.to === null) {
				throw new Error(
					`step ${c.step}: a timelock operation cannot deploy without create2 (a contract creation)`,
				);
			}
			return viem.getAddress(c.to);
		}),
		values: calls.map((c) => c.value),
		payloads: calls.map((c) => c.data),
		predecessor: viem.zeroHash,
		salt,
	};
}

/** `hashOperationBatch` of OpenZeppelin 4.x and 5.x, computed off-chain. */
export function operationId(op: TimelockOperation): viem.Hex {
	return viem.keccak256(
		viem.encodeAbiParameters(BATCH_PARAMS, [
			op.targets,
			op.values,
			op.payloads,
			op.predecessor,
			op.salt,
		]),
	);
}

const HASH = /^0x[0-9a-fA-F]{64}$/;

function stepHashes(state: DeploymentState, step: string): viem.Hex[] {
	const artifacts = state[step]?.artifacts;
	if (!artifacts) return [];
	const found: string[] = [];
	for (const tx of Object.values(artifacts.txns ?? {})) found.push(tx.hash);
	for (const c of Object.values(artifacts.contracts ?? {})) found.push(c.deployTxnHash);
	const hashes = found
		.filter((h): h is string => typeof h === 'string' && HASH.test(h))
		.map((h) => h.toLowerCase() as viem.Hex);
	return [...new Set(hashes)].sort();
}

/**
 * The salt of a timelock operation, stable across runs over the same record:
 * `keccak256(encodeAbiParameters([{type:'string[]'},{type:'bytes32[][]'}], [steps, hashes]))`.
 * `steps` are the distinct step names of the operation in order of first appearance, as the capture recorded them
 * (`CapturedTx.step`, the root step). `hashes[i]` are the hashes of the previous transactions of step `i` in the
 * record read before the fork build: `hash` of `state[step].artifacts.txns` and `deployTxnHash` of
 * `state[step].artifacts.contracts`. Only the top level of the artifacts counts (not the nested `imports` of a
 * clone) and only values that are 32 bytes of hex. They are lower-cased, deduplicated and sorted ascending. A step
 * without `state` gives `[]`. `--timelock-salt` replaces the salt as a whole.
 */
export function operationSalt(steps: string[], state: DeploymentState): viem.Hex {
	return viem.keccak256(
		viem.encodeAbiParameters(
			[{ type: 'string[]' }, { type: 'bytes32[][]' }],
			[steps, steps.map((s) => stepHashes(state, s))],
		),
	);
}

/** Order: done, ready, pending, unscheduled. `timestamp` is `getTimestamp(id)`, 0 when unscheduled. */
export async function operationState(
	reader: ChainReader,
	timelock: viem.Address,
	id: viem.Hex,
): Promise<{ state: TimelockState; timestamp: bigint }> {
	const [done, ready, pending, timestamp] = await Promise.all([
		reader.call(timelock, timelockFn('isOperationDone'), [id]),
		reader.call(timelock, timelockFn('isOperationReady'), [id]),
		reader.call(timelock, timelockFn('isOperationPending'), [id]),
		reader.call(timelock, timelockFn('getTimestamp'), [id]),
	]);
	const state: TimelockState = done
		? 'done'
		: ready
			? 'ready'
			: pending
				? 'pending'
				: 'unscheduled';
	return { state, timestamp: timestamp as bigint };
}

/** `hashOperationBatch(...)` of the timelock itself. */
export async function onChainOperationId(
	reader: ChainReader,
	timelock: viem.Address,
	op: TimelockOperation,
): Promise<viem.Hex> {
	return (await reader.call(timelock, timelockFn('hashOperationBatch'), [
		op.targets,
		op.values,
		op.payloads,
		op.predecessor,
		op.salt,
	])) as viem.Hex;
}

export function scheduleCallData(op: TimelockOperation, delay: bigint): viem.Hex {
	return viem.encodeFunctionData({
		abi: TIMELOCK_ABI,
		functionName: 'scheduleBatch',
		args: [op.targets, op.values, op.payloads, op.predecessor, op.salt, delay],
	});
}

export function executeCallData(op: TimelockOperation): viem.Hex {
	return viem.encodeFunctionData({
		abi: TIMELOCK_ABI,
		functionName: 'executeBatch',
		args: [op.targets, op.values, op.payloads, op.predecessor, op.salt],
	});
}

/** A `cast send` of `executeBatch` for an open EXECUTOR_ROLE; no `--value`: the timelock pays from its balance. */
export function castExecuteLine(timelock: viem.Address, op: TimelockOperation): string {
	const list = (items: string[]) => `"[${items.join(',')}]"`;
	return [
		'cast send',
		viem.getAddress(timelock),
		'"executeBatch(address[],uint256[],bytes[],bytes32,bytes32)"',
		list(op.targets.map((t) => viem.getAddress(t))),
		list(op.values.map((v) => v.toString())),
		list(op.payloads),
		op.predecessor,
		op.salt,
		'--rpc-url "$RPC_URL"',
	].join(' ');
}
