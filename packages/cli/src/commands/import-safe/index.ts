import _ from 'lodash';
import * as viem from 'viem';
import { ChainDefinition } from '@usecannon/builder';
import type { ChainBuilderRuntime, DeploymentInfo } from '@usecannon/builder';
import { importStep } from '../import-step';
import type { PlanReport } from '../plan/types';
import { checkPlanFile } from './file';
import type { BatchUnit, OperationUnit } from './file';
import { createFinder } from './search';
import { sliceBatchLogs, sliceOperationLogs } from './slice';
import type { Sliced } from './slice';
import { viewRuntime } from './views';
import type { CallView } from './views';
import { walkExecutions } from './walk';

export { ImportSafeError } from './file';

export interface ImportSafeResult {
	/** one line per imported unit: its steps, in the order they were imported */
	imported: string[];
	/** what the walk found (not executed, skipped, executed with nothing to import) and the batches skipped here */
	lines: string[];
	/** the units that failed: nothing of them was imported */
	errors: string[];
}

/** the kinds of steps that have an `importExisting` and a transaction of their own */
const IMPORTABLE = new Set(['deploy', 'contract', 'invoke', 'call']);

type Unit = BatchUnit | OperationUnit;

/** a unit that passed every check: its calls grouped by step, each as the builder is to read it */
interface Checked {
	unit: Unit;
	txHash: viem.Hex;
	steps: Map<string, CallView[]>;
}

const batchName = (b: BatchUnit) => `batch ${b.safeTxHash}`;
const unitName = (u: Unit) => (u.kind === 'batch' ? batchName(u) : `timelock operation ${u.id}`);
const batchWhere = (b: BatchUnit) => `${batchName(b)} (Safe ${b.safe}, nonce ${b.nonce})`;

/** `deploy.flow` is the step `flow` of the section `deploy` of the raw definition */
function rawConfigOf(def: DeploymentInfo['def'], step: string): Record<string, any> | undefined {
	const [kind, ...rest] = step.split('.');
	return (def as Record<string, any>)[kind]?.[rest.join('.')];
}

/**
 * The errors of one step of a unit, in the order the plan lists them: the definition, the kind, the artifact, and for
 * a CREATE2 deploy the code at its address. No call of the step is sent anywhere: this only reads the chain.
 */
async function checkStep(
	a: { runtime: ChainBuilderRuntime; deployInfo: DeploymentInfo },
	unit: Unit,
	step: string,
	calls: { to: string | null; data: string }[],
): Promise<string | null> {
	const raw = rawConfigOf(a.deployInfo.def, step);
	if (!raw) return `step ${step} of ${unitName(unit)} is not in the record's definition`;
	const kind = step.split('.')[0];
	if (!IMPORTABLE.has(kind)) {
		return `step ${step} of ${unitName(unit)} is a ${kind} step: import-safe imports deploy and invoke steps`;
	}
	if (kind === 'invoke' || kind === 'call') return null;

	const artifact = String(raw.artifact ?? '');
	if (!artifact.includes('<%=') && !a.runtime.misc.artifacts[artifact]) {
		return `the artifact ${artifact} of step ${step} is not in the record's misc data`;
	}
	if (!raw.create2) return null;
	for (const call of calls) {
		// the formula of the builder's deploy: the factory is the target of the call, its data is `salt ++ bytecode`
		const address = viem.getContractAddress({
			opcode: 'CREATE2',
			from: call.to as viem.Address,
			salt: viem.slice(call.data as viem.Hex, 0, 32),
			bytecode: viem.slice(call.data as viem.Hex, 32),
		});
		const code = await a.runtime.provider.getCode({ address });
		if (!code || code === '0x') {
			return `no code at ${address}, the create2 address of step ${step} in ${unitName(unit)}`;
		}
	}
	return null;
}

/**
 * Imports the steps of the executed Safe batches and timelock operations of `plan` into `deployInfo.state`, nothing is
 * sent. Every unit is read and checked before the first step is written; a unit that fails imports nothing and the
 * later batches of its Safe are skipped. Throws `ImportSafeError` when the file does not hold together.
 */
export async function importSafe(a: {
	runtime: ChainBuilderRuntime;
	deployInfo: DeploymentInfo;
	plan: PlanReport;
	chainId: number;
	packageRef: string;
	meta: any;
}): Promise<ImportSafeResult> {
	const { runtime, deployInfo } = a;
	const file = checkPlanFile(a.plan, { chainId: a.chainId, packageRef: a.packageRef });
	const walk = await walkExecutions(file, createFinder(runtime.provider, file.block));
	const result: ImportSafeResult = {
		imported: [],
		lines: [...walk.lines],
		errors: [...walk.errors],
	};
	if (deployInfo.miscUrl) await runtime.restoreMisc(deployInfo.miscUrl);

	// 1. read and check every executed unit; nothing is written yet
	const checked: Checked[] = [];
	const failedSafes = new Map<string, BatchUnit>();
	for (const { unit, txHash } of walk.executed) {
		const earlier = unit.kind === 'batch' ? failedSafes.get(unit.safe.toLowerCase()) : undefined;
		if (unit.kind === 'batch' && earlier) {
			result.lines.push(
				`skipped: ${batchWhere(unit)} follows ${batchName(earlier)} that was not imported`,
			);
			continue;
		}
		const error = await readUnit(a, unit, txHash, checked);
		if (error) {
			result.errors.push(error);
			if (unit.kind === 'batch') failedSafes.set(unit.safe.toLowerCase(), unit);
		}
	}

	// 2. import the steps in the order of the definition, over all the units. A step that fails takes its unit out, and
	// with a batch the later batches of its Safe; the record goes back to what it was and the rest is imported again.
	const before = _.cloneDeep(deployInfo.state);
	const order = new ChainDefinition(deployInfo.def).topologicalActions;
	const active = new Set(checked);
	let done = new Map<Checked, string[]>();
	for (let again = true; again;) {
		again = false;
		done = new Map();
		deployInfo.state = _.cloneDeep(before);
		for (const step of order) {
			const owner = [...active].find((c) => c.steps.has(step));
			if (!owner) continue;
			const views = owner.steps.get(step)!;
			try {
				await importStep(
					() => viewRuntime(runtime, views, step),
					deployInfo,
					step,
					views.map((v) => v.txHash),
					{
						meta: a.meta,
						chainId: a.chainId,
						fullPackageRef: a.packageRef,
						populateMissing: false,
					},
				);
				done.set(owner, [...(done.get(owner) ?? []), step]);
			} catch (err) {
				result.errors.push(`step ${step} of ${unitName(owner.unit)}: ${(err as Error).message}`);
				active.delete(owner);
				if (owner.unit.kind === 'batch') {
					const failedBatch = owner.unit;
					for (const c of [...active]) {
						const u = c.unit;
						if (u.kind === 'batch' && u.safe === failedBatch.safe && u.nonce > failedBatch.nonce) {
							result.lines.push(
								`skipped: ${batchWhere(u)} follows ${batchName(failedBatch)} that was not imported`,
							);
							active.delete(c);
						}
					}
				}
				again = true;
				break;
			}
		}
	}

	for (const [c, steps] of done) {
		const head =
			c.unit.kind === 'batch'
				? `batch ${c.unit.safeTxHash} (Safe ${c.unit.safe}, nonce ${c.unit.nonce})`
				: unitName(c.unit);
		result.imported.push(`imported: ${head}: ${steps.join(', ')}`);
	}
	return result;
}

/** Reads the receipt of an executed unit, cuts its logs, checks its steps; a unit that holds goes to `checked`. */
async function readUnit(
	a: { runtime: ChainBuilderRuntime; deployInfo: DeploymentInfo },
	unit: Unit,
	txHash: viem.Hex,
	checked: Checked[],
): Promise<string | null> {
	const receipt = await a.runtime.provider.getTransactionReceipt({ hash: txHash });
	const logs = receipt.logs as viem.Log[];
	const sliced: Sliced =
		unit.kind === 'batch'
			? sliceBatchLogs(logs, { safe: unit.safe, safeTxHash: unit.safeTxHash, calls: unit.calls })
			: sliceOperationLogs(logs, {
					timelock: unit.timelock,
					id: unit.id,
					calls: unit.calls,
					sentTo: receipt.to ?? null,
				});
	if (!sliced.ok) return sliced.detail;

	const from = unit.kind === 'batch' ? unit.safe : unit.timelock;
	const steps = new Map<string, CallView[]>();
	const raws = new Map<string, { to: string | null; data: string }[]>();
	for (const [i, call] of unit.calls.entries()) {
		const view: CallView = {
			txHash,
			from,
			to: viem.getAddress(call.to as string),
			input: call.data as viem.Hex,
			logs: sliced.slices[i],
		};
		steps.set(call.step, [...(steps.get(call.step) ?? []), view]);
		raws.set(call.step, [...(raws.get(call.step) ?? []), call]);
	}
	for (const [step, calls] of raws) {
		const error = await checkStep(a, unit, step, calls);
		if (error) return error;
	}
	checked.push({ unit, txHash, steps });
	return null;
}
