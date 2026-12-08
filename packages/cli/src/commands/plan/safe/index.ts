import * as viem from 'viem';
import type { ContractData, DeploymentState } from '@usecannon/builder';
import { ChainReader, isTransportError } from '../read';
import { canonicalValue } from '../value';
import { TIMELOCK_ABI } from './abi';
import { cutStages, proposeLine, toSafeTx } from './batch';
import type { Capture } from './capture';
import { safeTxHashes } from './hash';
import { SafeInfo, onChainSafeTxHash, probeSafe, resolveMultiSend } from './probe';
import { splitSignatures, verifyBatch } from './signatures';
import {
	TimelockInfo,
	castExecuteLine,
	executeCallData,
	hasRole,
	onChainOperationId,
	operationId,
	operationOf,
	operationSalt,
	operationState,
	probeTimelock,
	scheduleCallData,
} from './timelock';
import type { CapturedTx, SafeBatchStage, SafeCallRow, SafeReport, TimelockStage } from './types';

type Errors = SafeReport['errors'];

interface Imports {
	contracts?: Record<string, ContractData>;
	imports?: Record<string, Imports>;
}

/** The name (the key in the step state) and ABI of every contract the step states record, nested `imports` included, by lower-case address. */
function abisOf(state: DeploymentState): Map<string, { name: string; abi: viem.Abi }> {
	const out = new Map<string, { name: string; abi: viem.Abi }>();
	const collect = (node: Imports) => {
		for (const [name, c] of Object.entries(node.contracts ?? {}))
			out.set(c.address.toLowerCase(), { name, abi: c.abi });
		for (const child of Object.values(node.imports ?? {})) collect(child);
	};
	for (const step of Object.values(state)) collect(step.artifacts as Imports);
	return out;
}

function callRow(tx: CapturedTx, abis: ReturnType<typeof abisOf>): SafeCallRow {
	const row: SafeCallRow = {
		step: tx.step,
		to: tx.to === null ? null : viem.getAddress(tx.to),
		value: tx.value.toString(),
		data: tx.data,
	};
	if (tx.logs) {
		row.logs = tx.logs.map((l) => ({ address: viem.getAddress(l.address), topic0: l.topic0 }));
	}
	const known = tx.to === null ? undefined : abis.get(tx.to.toLowerCase());
	if (known) {
		const { name, abi } = known;
		row.contract = name;
		try {
			const decoded = viem.decodeFunctionData({ abi, data: tx.data });
			row.func = decoded.functionName;
			row.args = (decoded.args ?? []).map(canonicalValue);
		} catch {
			// a selector the contract does not have: the row stays undecoded
		}
	}
	return row;
}

/**
 * The `safe` section of the plan: stages of the captured sends, a batch per Safe stage with its nonce and hashes
 * checked against the Safe itself, a stage of the transactions of each other signer, a stage per timelock operation
 * (its id, salt and state at the checked block, with the Safe batch that schedules it and the one or the `cast send`
 * that executes it), signatures, signatures under hashes that no batch has, and errors. An error of the
 * sends or of the senders (steps 1-3) leaves no stages; a batch that fails its own check is left out and the others stay.
 */
export async function planSafe(a: {
	reader: ChainReader;
	chainId: number;
	capture: Capture;
	/** the Safe of --safe, probed by the caller */
	safe: SafeInfo;
	/** --safe-nonce: the nonce of the first batch of `safe` (the caller checked it is not below safe.nonce) */
	nonce?: bigint;
	/** --safe-multisend: MultiSendCallOnly of `safe` */
	multiSend?: viem.Address;
	/** --safe-signatures, loaded */
	signatures?: Map<string, viem.Hex>;
	/** --timelock, probed by the caller: the stages of this address are timelock operations */
	timelock?: TimelockInfo;
	/** --timelock-salt: replaces the derived salt of the operation; an error when the plan has several */
	timelockSalt?: viem.Hex;
	/** the record as read, before the fork build: the salt of an operation comes from it */
	recordState: DeploymentState;
	/** the record is partial (`deployInfo.status === 'partial'`): the report says so */
	partialRecord: boolean;
}): Promise<SafeReport> {
	const { reader, capture } = a;
	const errors: Errors = [];
	for (const [step, detail] of capture.failed) errors.push({ step, detail });
	for (const item of capture.unattributed) {
		const at = item.indexOf(' in ');
		const method = at < 0 ? item : item.slice(0, at);
		errors.push({
			...(at < 0 ? {} : { step: item.slice(at + 4) }),
			detail: `${method} has no readable sender, the plan cannot attribute it to a Safe`,
		});
	}

	const safes = new Map<string, SafeInfo>([[a.safe.address.toLowerCase(), a.safe]]);
	const timelocks = new Map<string, TimelockInfo>();
	if (a.timelock) timelocks.set(a.timelock.address.toLowerCase(), a.timelock);
	const notSender = new Set<string>();
	for (const tx of capture.txs) {
		const key = tx.from.toLowerCase();
		if (safes.has(key) || timelocks.has(key) || notSender.has(key)) continue;
		try {
			const info = await probeSafe(reader, tx.from);
			const timelock = info ? null : await probeTimelock(reader, tx.from);
			if (info) safes.set(key, info);
			else if (timelock) timelocks.set(key, timelock);
			else notSender.add(key);
		} catch (e) {
			if (isTransportError(e)) throw e;
			notSender.add(key);
			errors.push({ step: tx.step, detail: (e as Error).message });
		}
	}
	for (const tx of capture.txs) {
		if (tx.to !== null) continue;
		const from = tx.from.toLowerCase();
		if (safes.has(from))
			errors.push({ step: tx.step, detail: 'a Safe cannot deploy without create2' });
		else if (timelocks.has(from)) {
			errors.push({ step: tx.step, detail: 'a timelock operation cannot deploy without create2' });
		}
	}

	const multiSends = new Map<string, viem.Address>();
	const unresolved = new Set<string>();
	const row = (info: SafeInfo): SafeReport['safes'][number] => ({
		address: info.address,
		version: info.version,
		threshold: info.threshold,
		owners: [...info.owners],
		nonce: info.nonce.toString(),
		multiSend: multiSends.get(info.address.toLowerCase()) ?? null,
		...(unresolved.has(info.address.toLowerCase()) ? { multiSendUnresolved: true as const } : {}),
	});
	if (errors.length > 0) {
		return {
			safes: [row(a.safe)],
			stages: [],
			unknownSignatures: [],
			errors,
			partialRecord: a.partialRecord,
		};
	}

	const abis = abisOf(capture.state);
	for (const key of timelocks.keys()) {
		if (!abis.has(key)) abis.set(key, { name: 'TimelockController', abi: TIMELOCK_ABI });
	}
	const mainKey = a.safe.address.toLowerCase();
	const stages: SafeReport['stages'] = [];
	const hashes = new Set<string>();
	const nextNonce = new Map<string, bigint>();

	/**
	 * One Safe batch of `calls` at the next nonce of `info`, checked against the Safe itself. Null (with an error) when
	 * the batch fails its own check; the nonce is spent either way, as the error leaves the plan at exit 1.
	 */
	const makeBatch = async (
		info: SafeInfo,
		calls: CapturedTx[],
		step: string,
	): Promise<SafeBatchStage | null> => {
		const key = info.address.toLowerCase();
		const isMain = key === mainKey;
		const nonce = nextNonce.get(key) ?? (isMain ? (a.nonce ?? info.nonce) : info.nonce);
		nextNonce.set(key, nonce + 1n);

		let multiSend: viem.Address = viem.zeroAddress;
		if (calls.length > 1) {
			try {
				multiSend = await resolveMultiSend(reader, info.version, isMain ? a.multiSend : undefined);
			} catch (e) {
				errors.push({ step, detail: (e as Error).message });
				unresolved.add(key);
				return null;
			}
			multiSends.set(key, multiSend);
		}
		const tx = toSafeTx(calls, multiSend, nonce);
		const h = safeTxHashes({ chainId: a.chainId, safe: info.address, tx });
		hashes.add(h.safeTxHash.toLowerCase());
		const onChain = await onChainSafeTxHash(reader, info.address, tx);
		if (h.domainHash.toLowerCase() !== info.domainSeparator.toLowerCase()) {
			errors.push({
				step,
				detail: `domain hash ${h.domainHash} differs from the domainSeparator ${info.domainSeparator} of Safe ${info.address}`,
			});
			return null;
		}
		if (h.safeTxHash.toLowerCase() !== onChain.toLowerCase()) {
			errors.push({
				step,
				detail: `safeTxHash ${h.safeTxHash} differs from getTransactionHash ${onChain} of Safe ${info.address}`,
			});
			return null;
		}
		const verified = await verifyBatch({
			reader,
			safe: info,
			tx,
			safeTxHash: h.safeTxHash,
			blob: a.signatures?.get(h.safeTxHash.toLowerCase()),
		});
		return {
			kind: 'batch',
			safe: info.address,
			nonce: nonce.toString(),
			calls: calls.map((c) => callRow(c, abis)),
			tx: {
				to: viem.getAddress(tx.to),
				value: tx.value.toString(),
				data: tx.data,
				operation: tx.operation,
				safeTxGas: tx.safeTxGas.toString(),
				baseGas: tx.baseGas.toString(),
				gasPrice: tx.gasPrice.toString(),
				gasToken: tx.gasToken,
				refundReceiver: tx.refundReceiver,
				nonce: tx.nonce.toString(),
			},
			domainHash: h.domainHash,
			messageHash: h.messageHash,
			safeTxHash: h.safeTxHash,
			signatures: verified.signatures,
			approvedOnChain: verified.approvedOnChain.map((o) => viem.getAddress(o)),
			confirmations: verified.confirmations,
			threshold: info.threshold,
			propose: proposeLine(info.address, tx),
		};
	};

	/** A call of a Safe to the timelock that never ran on the fork: no hash, no logs. */
	const synthetic = (from: viem.Address, to: viem.Address, data: viem.Hex, step: string) =>
		({ step, from, to, value: 0n, data }) satisfies CapturedTx;

	/**
	 * One timelock operation. Its own checks run first, so an operation they refuse spends no nonce; a schedule or
	 * execute batch that then fails its own check still spends its nonce (see makeBatch). Null (with an error) drops it.
	 */
	let operations = 0;
	const timelockStage = async (
		tl: TimelockInfo,
		calls: CapturedTx[],
	): Promise<TimelockStage | null> => {
		const steps = [...new Set(calls.map((c) => c.step))];
		const step = steps.join(', ');
		// one salt cannot id several operations: with two or more the flag is an error (below) and none gets it
		const salt =
			(operations === 1 ? a.timelockSalt : undefined) ?? operationSalt(steps, a.recordState);
		const op = operationOf(calls, salt);
		const id = operationId(op);
		const onChain = await onChainOperationId(reader, tl.address, op);
		if (id.toLowerCase() !== onChain.toLowerCase()) {
			errors.push({
				step,
				detail: `operation id ${id} differs from hashOperationBatch ${onChain} of timelock ${tl.address}`,
			});
			return null;
		}
		if (!(await hasRole(reader, tl.address, tl.proposerRole, a.safe.address))) {
			errors.push({
				step,
				detail: `Safe ${a.safe.address} has no PROPOSER_ROLE on timelock ${tl.address}: it cannot schedule the operation`,
			});
			return null;
		}
		const { state, timestamp } = await operationState(reader, tl.address, id);
		let executor: SafeInfo | undefined;
		if (state !== 'done' && !tl.openExecutor) {
			for (const candidate of safes.values()) {
				if (await hasRole(reader, tl.address, tl.executorRole, candidate.address)) {
					executor = candidate;
					break;
				}
			}
			if (!executor) {
				errors.push({
					step,
					detail: `nobody can execute operation ${id} of timelock ${tl.address}: EXECUTOR_ROLE is not open and no Safe of the plan has it`,
				});
				return null;
			}
		}
		const readyAt =
			state === 'done'
				? null
				: state === 'unscheduled'
					? ((await reader.getBlockTimestamp()) + tl.minDelay).toString()
					: timestamp.toString();

		let schedule: SafeBatchStage | null = null;
		if (state === 'unscheduled') {
			const data = scheduleCallData(op, tl.minDelay);
			schedule = await makeBatch(a.safe, [synthetic(a.safe.address, tl.address, data, step)], step);
			if (!schedule) return null;
		}
		let execute: TimelockStage['execute'] = null;
		if (state !== 'done') {
			if (executor) {
				const data = executeCallData(op);
				execute = await makeBatch(
					executor,
					[synthetic(executor.address, tl.address, data, step)],
					step,
				);
				if (!execute) return null;
			} else {
				execute = { kind: 'send', command: castExecuteLine(tl.address, op) };
			}
		}
		return {
			kind: 'timelock',
			timelock: tl.address,
			minDelay: tl.minDelay.toString(),
			id,
			salt,
			predecessor: op.predecessor,
			calls: calls.map((c) => callRow(c, abis)),
			state,
			readyAt,
			schedule,
			execute,
		};
	};

	const cut = cutStages(capture.txs, (addr) =>
		safes.has(addr.toLowerCase())
			? 'safe'
			: timelocks.has(addr.toLowerCase())
				? 'timelock'
				: 'signer',
	);
	operations = cut.filter((s) => s.kind === 'timelock').length;
	if (a.timelockSalt && operations > 1) {
		errors.push({
			detail: `--timelock-salt applies to one timelock operation; the plan has ${operations}`,
		});
	}
	for (const stage of cut) {
		if (stage.kind === 'signer') {
			stages.push({
				kind: 'signer',
				signer: viem.getAddress(stage.signer),
				calls: stage.calls.map((c) => callRow(c, abis)),
			});
		} else if (stage.kind === 'timelock') {
			const tl = timelocks.get(stage.timelock.toLowerCase()) as TimelockInfo;
			const built = await timelockStage(tl, stage.calls);
			if (built) stages.push(built);
		} else {
			const info = safes.get(stage.safe.toLowerCase()) as SafeInfo;
			const step = [...new Set(stage.calls.map((c) => c.step))].join(', ');
			const batch = await makeBatch(info, stage.calls, step);
			if (batch) stages.push(batch);
		}
	}

	const ownerSet = new Set(
		[...safes.values()].flatMap((s) => s.owners.map((o) => o.toLowerCase())),
	);
	const unknownSignatures: SafeReport['unknownSignatures'] = [];
	for (const [hash, blob] of a.signatures ?? []) {
		if (hashes.has(hash.toLowerCase())) continue;
		for (const sig of await splitSignatures(hash as viem.Hex, blob)) {
			unknownSignatures.push({
				safeTxHash: hash,
				signer: sig.signer,
				kind: sig.kind,
				owner: sig.signer !== null && ownerSet.has(sig.signer.toLowerCase()),
				accepted: false,
				error: 'no batch of this plan has this safeTxHash',
			});
		}
	}

	return {
		safes: [...safes.values()].map(row),
		stages,
		unknownSignatures,
		errors,
		partialRecord: a.partialRecord,
	};
}
