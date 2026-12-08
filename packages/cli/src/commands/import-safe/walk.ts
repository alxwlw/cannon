import * as viem from 'viem';
import type { BatchUnit, ImportUnit, OperationUnit } from './file';
import type { Finder } from './search';

export interface ExecutedUnit {
	unit: BatchUnit | OperationUnit;
	txHash: viem.Hex;
}

export interface Walk {
	executed: ExecutedUnit[];
	lines: string[];
	errors: string[];
}

const where = (b: BatchUnit) => `batch ${b.safeTxHash} (Safe ${b.safe}, nonce ${b.nonce})`;

/** batches per Safe, Safes in order of first appearance, each Safe by nonce */
function bySafe(units: ImportUnit[]): BatchUnit[][] {
	const groups = new Map<string, BatchUnit[]>();
	for (const u of units) {
		if (u.kind !== 'batch') continue;
		const key = u.safe.toLowerCase();
		const group = groups.get(key) ?? [];
		group.push(u);
		groups.set(key, group);
	}
	return [...groups.values()].map((g) =>
		g.sort((a, b) => (a.nonce < b.nonce ? -1 : a.nonce > b.nonce ? 1 : 0)),
	);
}

/**
 * Finds on chain which units were executed. The batches of a Safe go by nonce: the first one that is not found, or
 * was found failed, stops its Safe, and the later batches of that Safe are named, not searched. A `schedule` or
 * `execute` batch keeps its place in the sequence but imports nothing. A timelock operation is searched by its
 * `CallExecuted`, whoever executed it; one that was `done` at the plan's block is not searched.
 */
export async function walkExecutions(
	plan: { block: bigint; units: ImportUnit[] },
	find: Finder,
): Promise<Walk> {
	const executed: ExecutedUnit[] = [];
	const lines: string[] = [];
	const errors: string[] = [];

	for (const batches of bySafe(plan.units)) {
		let stopped: BatchUnit | null = null;
		for (const b of batches) {
			if (stopped) {
				lines.push(
					`skipped: ${where(b)} follows batch ${stopped.safeTxHash} that was not imported`,
				);
				continue;
			}
			const found = await find.safeExecution(b.safe, b.safeTxHash);
			if (!found) {
				lines.push(`not executed: ${where(b)}`);
				stopped = b;
			} else if (!found.success) {
				errors.push(
					`${where(b)} failed on chain in transaction ${found.txHash}: its calls reverted, nothing to import`,
				);
				stopped = b;
			} else if (b.role === 'calls') {
				executed.push({ unit: b, txHash: found.txHash });
			} else {
				lines.push(
					`executed: the ${b.role} batch ${b.safeTxHash} of timelock operation ${b.operation}, nothing to import`,
				);
			}
		}
	}

	for (const u of plan.units) {
		if (u.kind !== 'timelock') continue;
		if (u.state === 'done') {
			lines.push(
				`timelock operation ${u.id} was executed before block ${plan.block} of this plan.json: import it with the plan.json of the run that planned it`,
			);
			continue;
		}
		const txHash = await find.operationExecution(u.timelock, u.id);
		if (txHash) executed.push({ unit: u, txHash });
		else lines.push(`not executed: timelock operation ${u.id} (timelock ${u.timelock})`);
	}

	return { executed, lines, errors };
}
