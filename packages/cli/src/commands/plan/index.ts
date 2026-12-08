import path from 'node:path';
import { DeploymentInfo } from '@usecannon/builder';
import { getPackageInfo, loadCannonfile } from '../../helpers';
import type * as viem from 'viem';
import { HintsModule, loadHints, makeRead } from './hints';
import { computePending, createReadOnlyRuntime } from './pending';
import { ChainReader, countTransportFailures, PinnedChain } from './read';
import { buildReport } from './report';
import { captureBuild } from './safe/capture';
import { planSafe } from './safe/index';
import { probeSafe } from './safe/probe';
import { probeTimelock } from './safe/timelock';
import { loadSignatures } from './safe/signatures';
import { Finding, toRows, Verdict } from './rows';
import { PlanSources } from './sources';
import { synthesizeRecord } from './synth';
import { PendingChange, PlanReport, StepResult } from './types';
import { loadAnchors, resolveSynthesis } from './unresolved';
import { walkRecord } from './walk';

type CountedChain = PinnedChain & { transportFailures(): number };

export interface PlanOptions {
	/**
	 * `name:version@preset`, an `ipfs://` url, or the path of a cannonfile (`*.toml`): a cannonfile is checked without a
	 * record.
	 */
	packageRef: string;
	chainId?: number;
	cannonfile?: string;
	hints?: string;
	depth?: number;
	bytecode: boolean;
	/** A cannonfile run only: the `--anchors` file, live addresses by context path. */
	anchors?: string;
	/** The Safe that signs the steps without a `from`: switches the `safe` section on (a record and `cannonfile` needed). */
	safe?: viem.Address;
	/** The nonce of the first batch of `safe` (default: its `nonce()` at the block). */
	safeNonce?: bigint;
	/** The JSON file of collected signatures. */
	safeSignatures?: string;
	/** MultiSendCallOnly to batch through instead of the canonical one. */
	safeMultisend?: viem.Address;
	/** Needs `safe`: the TimelockController that signs the steps without a `from` instead of the Safe. */
	timelock?: viem.Address;
	/** Needs `safe`: the salt of the timelock operation, instead of the derived one (lower case). */
	timelockSalt?: viem.Hex;
}

/** A package reference that names a cannonfile: the run synthesizes the record instead of reading one. */
export function isCannonfile(ref: string): boolean {
	return ref.endsWith('.toml');
}

/**
 * The consistency of the `--safe*` flags with the package reference: no chain is needed, so the command checks them
 * before it reads anything, and `plan()` checks them again.
 */
export function checkSafeFlags(o: PlanOptions): void {
	const recordless = isCannonfile(o.packageRef);
	if (o.safe && recordless) {
		throw new Error(
			`--safe needs a package record and --cannonfile: ${o.packageRef} is a cannonfile run without a record, where every step runs and the batch would be the whole deployment`,
		);
	}
	if (o.safe && !o.cannonfile) {
		throw new Error(
			'--safe needs --cannonfile: the batches are the steps the cannonfile adds to the record',
		);
	}
	if (!o.safe) {
		const stray = (
			[
				['--safe-nonce', o.safeNonce],
				['--safe-signatures', o.safeSignatures],
				['--safe-multisend', o.safeMultisend],
				['--timelock', o.timelock],
				['--timelock-salt', o.timelockSalt],
			] as const
		)
			.filter(([, v]) => v !== undefined)
			.map(([flag]) => flag);
		if (stray.length > 0)
			throw new Error(`${stray.join(', ')} need${stray.length > 1 ? '' : 's'} --safe`);
	}
}

/**
 * Checks a deployed package record against the chain and, with a cannonfile, lists what a build would change. Given a
 * cannonfile in place of the package, there is no record: it is synthesized by building the cannonfile on a fork of the
 * chain at the same block, and then checked the same way.
 * What it reads from outside comes through `sources`: the chain on one block fixed by the source, the record and its
 * nested blobs from the storage, the fork and the artifacts of a cannonfile run (`--hints`, `--cannonfile` and
 * `--anchors` are files read from disk). It signs nothing on the chain and prints nothing to stdout (the start of the fork
 * logs to stderr; a hints module prints what it prints): the command prints the report.
 */
export async function plan(o: PlanOptions, sources: PlanSources): Promise<PlanReport> {
	const recordless = isCannonfile(o.packageRef);
	if (recordless && o.cannonfile) {
		throw new Error(
			`--cannonfile compares a record with a cannonfile; ${o.packageRef} is a cannonfile, there is no record`,
		);
	}
	if (!recordless && o.anchors) throw new Error('--anchors applies to a cannonfile run only');
	checkSafeFlags(o);

	const reader = countTransportFailures(sources.chain);
	if (o.chainId !== undefined && o.chainId !== reader.chainId) {
		throw new Error(
			`the RPC at the given URL is chain ${reader.chainId}, but --chain-id is ${o.chainId}`,
		);
	}

	return recordless ? planCannonfile(o, sources, reader) : planRecord(o, sources, reader);
}

async function planRecord(
	o: PlanOptions,
	sources: PlanSources,
	reader: CountedChain,
): Promise<PlanReport> {
	const { fullPackageRef, chainId, deployInfo } = await getPackageInfo(
		o.packageRef,
		reader.chainId,
		undefined,
		sources.storage,
	);
	if (chainId !== reader.chainId) {
		throw new Error(
			`the RPC at the given URL is chain ${reader.chainId}, but the package is deployed on chain ${chainId}`,
		);
	}

	const hints = await loadHints(o.hints);
	const steps = await checkRecord(deployInfo, fullPackageRef, o, {
		chainId,
		reader,
		readBlob: (url) => sources.storage.readBlob(url),
		hints,
	});

	let pending: PendingChange[] = [];
	if (o.cannonfile) {
		const { def } = await loadCannonfile(o.cannonfile);
		const runtime = createReadOnlyRuntime({ chainId, storage: sources.storage });
		pending = await computePending(deployInfo, def, runtime, chainId);
	}

	let safe: PlanReport['safe'];
	let forkFailures = 0;
	if (o.safe && o.cannonfile) {
		const info = await probeSafe(reader, o.safe);
		if (!info)
			throw new Error(
				`--safe ${o.safe} is not a Safe at block ${reader.blockNumber}: no code, or VERSION() fails`,
			);
		if (o.safeNonce !== undefined && o.safeNonce < info.nonce) {
			throw new Error(
				`--safe-nonce ${o.safeNonce} is below the nonce ${info.nonce} of Safe ${o.safe} at block ${reader.blockNumber}`,
			);
		}
		const timelock = o.timelock ? await probeTimelock(reader, o.timelock) : undefined;
		if (timelock === null) {
			throw new Error(
				`--timelock ${o.timelock} is not a TimelockController at block ${reader.blockNumber} (no code, or no getMinDelay/PROPOSER_ROLE/EXECUTOR_ROLE)`,
			);
		}
		const signatures = o.safeSignatures ? await loadSignatures(o.safeSignatures) : undefined;
		const { def } = await loadCannonfile(o.cannonfile);
		const cannonfile = o.cannonfile;
		const fork = await sources.fork();
		try {
			const capture = await captureBuild({
				record: deployInfo,
				def,
				chainId,
				fork,
				storage: sources.storage,
				getArtifact: (n) => sources.artifact(n, cannonfile),
				defaultSigner: o.timelock ?? o.safe,
			});
			safe = await planSafe({
				reader,
				chainId,
				capture,
				safe: info,
				nonce: o.safeNonce,
				multiSend: o.safeMultisend,
				signatures,
				timelock,
				timelockSalt: o.timelockSalt,
				recordState: deployInfo.state,
				partialRecord: deployInfo.status === 'partial',
			});
		} finally {
			await fork.close();
		}
		forkFailures = fork.transportFailures();
	}

	return buildReport({
		pkg: fullPackageRef,
		chainId,
		block: reader.blockNumber,
		steps,
		pending,
		safe,
		transportFailures: reader.transportFailures() + forkFailures,
	});
}

async function planCannonfile(
	o: PlanOptions,
	sources: PlanSources,
	reader: CountedChain,
): Promise<PlanReport> {
	const chainId = reader.chainId;
	const cannonfile = path.resolve(o.packageRef);
	// a typo in a file fails here, before the fork starts
	const anchors = await loadAnchors(o.anchors);
	const hints = await loadHints(o.hints);

	const fork = await sources.fork();
	let synth;
	try {
		synth = await synthesizeRecord({
			cannonfile,
			chainId,
			fork,
			storage: sources.storage,
			getArtifact: (n) => sources.artifact(n, cannonfile),
		});
	} finally {
		await fork.close();
	}

	const resolution = await resolveSynthesis(synth.record, synth.failed, anchors, chainId);
	const steps = await checkRecord(resolution.record, synth.packageRef, o, {
		chainId,
		reader,
		readBlob: synth.readBlob,
		hints,
		verdicts: resolution.verdicts,
	});

	return buildReport({
		pkg: synth.packageRef,
		chainId,
		block: reader.blockNumber,
		steps,
		pending: [],
		transportFailures: reader.transportFailures() + fork.transportFailures(),
		mode: 'recordless',
	});
}

/** The rows of a record, read or synthesized: the walk, then the enumerations of the hints, linked as the report has them. */
async function checkRecord(
	record: DeploymentInfo,
	pkg: string,
	o: PlanOptions,
	a: {
		chainId: number;
		reader: ChainReader;
		readBlob: (url: string) => Promise<any>;
		hints: HintsModule;
		verdicts?: ReadonlyMap<string, Verdict>;
	},
): Promise<StepResult[]> {
	const walked = await walkRecord(record, pkg, {
		chainId: a.chainId,
		reader: a.reader,
		readBlob: a.readBlob,
		hints: a.hints,
		depth: o.depth ?? Infinity,
		bytecode: o.bytecode,
		verdicts: a.verdicts,
	});

	// enumerations see the walked rows, linked as the report will have them, and may add more
	const read = makeRead(a.reader);
	const findings: Finding[] = [...walked];
	const seen = toRows(walked);
	for (const [index, enumerate] of (a.hints.enumerations ?? []).entries()) {
		// a failing enumeration is one error row: the rest of the report stands
		try {
			findings.push({
				of: 'enumeration',
				pkg,
				index,
				returned: await enumerate({ results: seen, read }),
			});
		} catch (threw) {
			findings.push({ of: 'enumeration', pkg, index, threw });
		}
	}
	return toRows(findings);
}
