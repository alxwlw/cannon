import _ from 'lodash';
import * as viem from 'viem';
import {
	CannonStorage,
	ChainBuilderContext,
	ChainBuilderRuntime,
	ChainDefinition,
	DeploymentInfo,
} from '@usecannon/builder';
import { recordedState, stepContexts } from './context';
import { shortError } from './error';
import { kindOf } from './kind';
import { PendingChange } from './types';

const READ_ONLY = 'cannon plan is read-only';

/**
 * A builder runtime that cannot sign and reads no chain. Both signer paths reject, and `getDefaultSigner` is always
 * given: without it the runtime would fall back to impersonating through the node's test client. No wallet client, no
 * account. Its provider refuses every request: the plan reads the chain through its pinned reader only, and the state
 * of a step is computed from the record. It has no `getArtifact` either: nothing is compiled, artifacts come from the
 * record's misc. Registry, loaders and the default loader scheme are the ones of `storage`.
 */
export function createReadOnlyRuntime(a: {
	chainId: number;
	storage: CannonStorage;
}): ChainBuilderRuntime {
	const refuse = () => Promise.reject(new Error(READ_ONLY));
	const provider = viem.createPublicClient({
		transport: viem.custom({
			request: async ({ method }) => {
				throw new Error(
					`the pending runtime reads no chain: cannon plan reads the chain through its pinned reader only (asked: ${method})`,
				);
			},
		}),
	});
	return new ChainBuilderRuntime(
		{
			provider,
			chainId: a.chainId,
			snapshots: false,
			allowPartialDeploy: false,
			getSigner: refuse,
			getDefaultSigner: refuse,
		},
		a.storage.registry,
		a.storage.loaders,
		a.storage.defaultLoaderScheme,
	);
}

// a change in one of these can alter the addresses and outputs steps downstream read
const OUTPUT_KINDS = new Set(['deploy', 'router', 'clone']);

/** Whether two step configs are equal with `depends` left out: it orders steps, a build does not act on it. */
const sameWithoutDepends = (a: unknown, b: unknown): boolean =>
	_.isEqual(_.omit(a as object, 'depends'), _.omit(b as object, 'depends'));

/**
 * What the next build of `gitDef` would add, change or remove against the recorded deployment. It compares the
 * builder's own step hashes with the recorded ones, the way `build()` decides to re-run a step, not the raw config
 * text: a `depends` edit is not a change. Nothing is compiled, so a changed contract source is not detected.
 * A step of the record's definition that has no state in the record is `not-executed` (a partial build skipped it).
 * A step that cannot be rendered is `changed` (`may-change` below an added, changed or not-executed dependency). A step whose state
 * cannot be computed is judged by its config: configured otherwise than recorded is `changed`, the same config below
 * such a dependency is `may-change`; with the same config and nothing upstream the failure is its own (a registry
 * lookup that failed) and computePending rejects. The context of a step comes from `stepContexts`.
 */
export async function computePending(
	record: DeploymentInfo,
	gitDef: ChainDefinition,
	runtime: ChainBuilderRuntime,
	chainId: number,
): Promise<PendingChange[]> {
	if (record.miscUrl) await runtime.restoreMisc(record.miscUrl);
	const recordDef = new ChainDefinition(record.def);
	const state = recordedState(record);

	const listed = new Map<string, PendingChange['change']>();

	const transitiveDeps = (n: string, seen = new Set<string>()): Set<string> => {
		for (const dep of gitDef.getDependencies(n)) {
			if (!seen.has(dep)) {
				seen.add(dep);
				transitiveDeps(dep, seen);
			}
		}
		return seen;
	};
	const upstream = (n: string, only?: (dep: string) => boolean) =>
		[...transitiveDeps(n)].some((dep) => {
			const change = listed.get(dep);
			return (
				(change === 'added' || change === 'changed' || change === 'not-executed') &&
				(!only || only(dep))
			);
		});

	/** Whether the cannonfile configures `n` as the record did: both rendered in `ctx`, `depends` left out. */
	const sameConfig = (n: string, config: unknown, ctx: ChainBuilderContext) => {
		let recorded: unknown;
		try {
			recorded = recordDef.getConfig(n, ctx);
		} catch {
			// the cannonfile's config renders in this context and the record's does not (or it has none): not the same
			return false;
		}
		return sameWithoutDepends(config, recorded);
	};

	type Change = 'changed' | 'may-change' | null;
	/** The change of a step present in both, or null when a build would leave it as recorded. */
	const judge = async (
		n: string,
		ctx: ChainBuilderContext,
		hash: string | null | undefined,
	): Promise<Change> => {
		const changedIf = (yes: boolean): Change => (yes ? 'changed' : null);
		let config: unknown;
		try {
			config = gitDef.getConfig(n, ctx);
			// clone always re-runs, so its hash says nothing: compare what it is configured with
			if (kindOf(n) === 'clone')
				return changedIf(!sameWithoutDepends(config, recordDef.getConfig(n, ctx)));
		} catch {
			// cannot be rendered against the record: a build would not run it as it is either
			return upstream(n) ? 'may-change' : 'changed';
		}
		let cur: string[] | null;
		try {
			cur = await gitDef.getState(n, runtime, ctx, false);
		} catch (err) {
			// the state needs what the record lacks (the artifact of an upgrade, a module not deployed yet): the config tells
			if (!sameConfig(n, config, ctx)) return 'changed';
			// the same config below an added, changed or not-executed dependency, whose outputs the record does not have
			if (upstream(n)) return 'may-change';
			// the same config and nothing upstream: a failure of its own (a registry lookup, say), not a change; the run fails
			throw new Error(`cannot compute the state of ${n}: ${shortError(err)}`);
		}
		return changedIf(hash !== 'SKIP' && !!cur && !cur.includes(hash || ''));
	};

	const scopedElsewhere = (n: string, ctx: ChainBuilderContext): boolean => {
		try {
			const cfg = gitDef.getConfig(n, ctx) as { chains?: number[] };
			return !!cfg.chains && !cfg.chains.includes(chainId);
		} catch {
			// a step that cannot be rendered stays listed
			return false;
		}
	};

	for await (const { step: n, recorded, ctx } of stepContexts(gitDef, record, chainId)) {
		if (!recorded) {
			// `build()` skips a step scoped to another chain without recording it, so its absence is not news (as in walk.ts)
			if (scopedElsewhere(n, ctx)) continue;
			// a step of the record's own definition without state was skipped by a partial build
			listed.set(n, recordDef.allActionNames.includes(n) ? 'not-executed' : 'added');
			continue;
		}
		const change = await judge(n, ctx, recorded.hash);
		if (change) listed.set(n, change);
	}

	// not changed itself, but built on an output that is
	for (const n of gitDef.topologicalActions) {
		if (!listed.has(n) && state[n] && upstream(n, (dep) => OUTPUT_KINDS.has(kindOf(dep)))) {
			listed.set(n, 'may-change');
		}
	}

	const pending: PendingChange[] = gitDef.topologicalActions
		.filter((n) => listed.has(n))
		.map((step) => ({ step, change: listed.get(step)! }));

	const kept = new Set(gitDef.allActionNames);
	for (const step of recordDef.topologicalActions) {
		if (state[step] && !kept.has(step)) pending.push({ step, change: 'removed' });
	}
	return pending;
}
