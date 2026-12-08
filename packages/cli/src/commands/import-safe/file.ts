import * as viem from 'viem';
import { toSafeTx } from '../plan/safe/batch';
import { safeTxHashes } from '../plan/safe/hash';
import { executeCallData, operationId, operationOf, scheduleCallData } from '../plan/safe/timelock';
import type {
	CapturedTx,
	SafeBatchStage,
	SafeCallRow,
	TimelockStage,
	TimelockState,
} from '../plan/safe/types';
import type { PlanReport } from '../plan/types';

/** A `plan.json` that cannot be imported: wrong file, or a file that does not hold together. */
export class ImportSafeError extends Error {}

/** A Safe batch of the file. `operation` is the id of the timelock operation a `schedule` or `execute` batch belongs to. */
export interface BatchUnit {
	kind: 'batch';
	role: 'calls' | 'schedule' | 'execute';
	safe: viem.Address;
	nonce: bigint;
	safeTxHash: viem.Hex;
	calls: SafeCallRow[];
	operation?: viem.Hex;
}

/** A timelock operation of the file. */
export interface OperationUnit {
	kind: 'timelock';
	timelock: viem.Address;
	id: viem.Hex;
	state: TimelockState;
	calls: SafeCallRow[];
}

export type ImportUnit = BatchUnit | OperationUnit;

const NO_SAFE = 'plan.json has no safe section: there is nothing to import';

/** Parses `plan.json`: the version and the `safe` section are checked, the rest is `checkPlanFile`. */
export function readPlanFile(text: string): PlanReport {
	let plan: PlanReport;
	try {
		plan = JSON.parse(text) as PlanReport;
	} catch (err) {
		throw new ImportSafeError(`plan.json is not valid JSON: ${(err as Error).message}`);
	}
	if (plan === null || typeof plan !== 'object' || plan.version !== 1) {
		const v = plan !== null && typeof plan === 'object' ? String(plan.version) : typeof plan;
		throw new ImportSafeError(`plan.json version ${v} is not supported, expected 1`);
	}
	if (!plan.safe) throw new ImportSafeError(NO_SAFE);
	return plan;
}

function captured(rows: SafeCallRow[], batch: string): CapturedTx[] {
	return rows.map((r, i) => {
		if (r.to === null) {
			throw new ImportSafeError(
				`call ${i} of ${batch} (step ${r.step}) has a null to: a contract creation cannot be imported`,
			);
		}
		return {
			step: r.step,
			from: viem.zeroAddress,
			to: viem.getAddress(r.to),
			value: BigInt(r.value),
			data: r.data as viem.Hex,
		};
	});
}

function same(a: string, b: string): boolean {
	return a.toLowerCase() === b.toLowerCase();
}

function checkBatch(plan: PlanReport, b: SafeBatchStage): void {
	const safe = viem.getAddress(b.safe);
	const nonce = BigInt(b.nonce);
	const where = `batch (Safe ${safe}, nonce ${nonce})`;
	const calls = captured(b.calls, `${where}`);
	if (BigInt(b.tx.nonce) !== nonce) {
		throw new ImportSafeError(`the nonce of the transaction of ${where} is ${b.tx.nonce}`);
	}
	let multiSend: viem.Address = viem.zeroAddress;
	if (calls.length > 1) {
		const ms = plan.safe?.safes.find((s) => same(s.address, safe))?.multiSend;
		if (!ms) {
			throw new ImportSafeError(
				`${where} has several calls, but plan.json has no MultiSend for it`,
			);
		}
		multiSend = viem.getAddress(ms);
	}
	const want = toSafeTx(calls, multiSend, nonce);
	const t = b.tx;
	const matches =
		same(t.to, want.to) &&
		BigInt(t.value) === want.value &&
		same(t.data, want.data) &&
		t.operation === want.operation &&
		BigInt(t.safeTxGas) === want.safeTxGas &&
		BigInt(t.baseGas) === want.baseGas &&
		BigInt(t.gasPrice) === want.gasPrice &&
		same(t.gasToken, want.gasToken) &&
		same(t.refundReceiver, want.refundReceiver) &&
		BigInt(t.nonce) === want.nonce;
	if (!matches) {
		throw new ImportSafeError(`the transaction of batch ${b.safeTxHash} does not match its calls`);
	}
	const { safeTxHash } = safeTxHashes({ chainId: plan.chainId, safe, tx: want });
	if (!same(safeTxHash, b.safeTxHash)) {
		throw new ImportSafeError(`safeTxHash ${b.safeTxHash} of ${where} does not match its fields`);
	}
}

function batchUnit(b: SafeBatchStage, role: BatchUnit['role'], operation?: viem.Hex): BatchUnit {
	const unit: BatchUnit = {
		kind: 'batch',
		role,
		safe: viem.getAddress(b.safe),
		nonce: BigInt(b.nonce),
		safeTxHash: b.safeTxHash as viem.Hex,
		calls: b.calls,
	};
	if (operation) unit.operation = operation;
	return unit;
}

function nestedMatches(b: SafeBatchStage, timelock: viem.Address, data: viem.Hex): boolean {
	return (
		b.calls.length === 1 &&
		b.calls[0].to !== null &&
		same(b.calls[0].to, timelock) &&
		same(b.calls[0].data, data)
	);
}

function checkOperation(plan: PlanReport, s: TimelockStage): ImportUnit[] {
	const timelock = viem.getAddress(s.timelock);
	const op = operationOf(captured(s.calls, `timelock operation ${s.id}`), s.salt as viem.Hex);
	const id = operationId(op);
	if (!same(id, s.id) || !same(s.predecessor, op.predecessor)) {
		throw new ImportSafeError(
			`id ${s.id} of the timelock operation does not match its calls, salt and predecessor`,
		);
	}
	const operation = id;
	const units: ImportUnit[] = [];
	if (s.schedule) {
		checkBatch(plan, s.schedule);
		if (!nestedMatches(s.schedule, timelock, scheduleCallData(op, BigInt(s.minDelay)))) {
			throw new ImportSafeError(
				`the schedule batch ${s.schedule.safeTxHash} of timelock operation ${s.id} does not schedule it`,
			);
		}
		units.push(batchUnit(s.schedule, 'schedule', operation));
	}
	if (s.execute?.kind === 'batch') {
		checkBatch(plan, s.execute);
		if (!nestedMatches(s.execute, timelock, executeCallData(op))) {
			throw new ImportSafeError(
				`the execute batch ${s.execute.safeTxHash} of timelock operation ${s.id} does not execute it`,
			);
		}
		units.push(batchUnit(s.execute, 'execute', operation));
	}
	units.push({ kind: 'timelock', timelock, id: operation, state: s.state, calls: s.calls });
	return units;
}

/**
 * Checks a `plan.json` against the command (chain, package) and against itself: every batch is recomputed from its
 * calls (transaction fields, `safeTxHash`), every timelock operation from its calls and salt, and its `schedule` and
 * `execute` batches must schedule and execute exactly that operation. The first error is thrown. The units come in
 * stage order; a timelock stage gives `schedule`, `execute`, then the operation; a `signer` stage gives none.
 */
export function checkPlanFile(
	plan: PlanReport,
	a: { chainId: number; packageRef: string },
): { block: bigint; units: ImportUnit[] } {
	if (plan.chainId !== a.chainId) {
		throw new ImportSafeError(
			`plan.json is for chain ${plan.chainId}, the command runs on chain ${a.chainId}`,
		);
	}
	if (plan.package !== a.packageRef) {
		throw new ImportSafeError(
			`plan.json is for package ${plan.package}, the command alters ${a.packageRef}`,
		);
	}
	if (!plan.safe) throw new ImportSafeError(NO_SAFE);
	const units: ImportUnit[] = [];
	for (const s of plan.safe.stages) {
		if (s.kind === 'batch') {
			checkBatch(plan, s);
			units.push(batchUnit(s, 'calls'));
		} else if (s.kind === 'timelock') {
			units.push(...checkOperation(plan, s));
		}
	}
	return { block: BigInt(plan.block), units };
}
