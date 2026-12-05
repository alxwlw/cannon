import _ from 'lodash';
import {
  addOutputsToContext,
  ChainArtifacts,
  ChainBuilderContext,
  ChainDefinition,
  createInitialContext,
  DeploymentInfo,
  DeploymentState,
  StepState,
} from '@usecannon/builder';

/**
 * The one walk of a deployment record that `cannon plan` shares. A record is read the way `build()` reads it: a step
 * produced what the record holds for it, and nothing when the record holds nothing. A record without `state`, or a
 * recorded step without `artifacts`, is a record of steps that produced nothing, not a crash.
 */

/** One step of a definition, in the order `build()` runs them, with the context `build()` gives it. */
export interface StepContext {
  /** `<kind>.<label>` */
  step: string;
  /** The record's state of the step, `artifacts` always present; undefined when the record has no such step. */
  recorded: StepState | undefined;
  /** The step's own recorded artifacts, `{}` when it has none. */
  own: ChainArtifacts;
  /** Fresh: the initial context, the artifacts of the step's dependencies (transitively) and `own`. */
  ctx: ChainBuilderContext;
}

/**
 * The state of a record with every step's `artifacts` present: a record without `state` has none, a step without
 * `artifacts` has `{}`. A new object: the record, its `state` and its steps stay as they were.
 */
export function recordedState(record: DeploymentInfo): DeploymentState {
  return _.mapValues(record.state ?? {}, (s) => ({ ...s, artifacts: s.artifacts ?? {} }));
}

const initialContext = (def: ChainDefinition, record: DeploymentInfo, chainId: number) =>
  createInitialContext(def, record.meta ?? {}, chainId, record.options ?? {});

/**
 * The steps of `def` in its topological order (not the order of the record's keys), each with the context `build()`
 * gives it: a fresh copy of the initial context (from the record's `meta` and `options`), the merged artifacts of the
 * step's direct dependencies, then the step's own recorded artifacts when the record has the step. Every step of `def`
 * hands its artifacts on, recorded or not: an unrecorded step passes on the artifacts of its own dependencies, so a
 * step below it still sees the steps above it. The record is not mutated.
 */
export async function* stepContexts(
  def: ChainDefinition,
  record: DeploymentInfo,
  chainId: number
): AsyncGenerator<StepContext> {
  const state = recordedState(record);
  const initial = await initialContext(def, record, chainId);
  const built = new Map<string, ChainArtifacts>();

  for (const step of def.topologicalActions) {
    const ctx = _.cloneDeep(initial);
    const artifacts: ChainArtifacts = {};
    for (const dep of def.getDependencies(step)) _.merge(artifacts, built.get(dep));
    addOutputsToContext(ctx, artifacts);

    const recorded: StepState | undefined = state[step];
    const own: ChainArtifacts = recorded?.artifacts ?? {};
    if (recorded) addOutputsToContext(ctx, own);
    built.set(step, _.merge(artifacts, own));

    yield { step, recorded, own, ctx };
  }
}

/**
 * The initial context with the artifacts of every recorded step, declared in `def` or not, in the order of the
 * record's state: the context an orphan is checked in. An orphan has no dependency list, so its target may be any
 * contract the record holds.
 */
export async function recordContext(
  def: ChainDefinition,
  record: DeploymentInfo,
  chainId: number
): Promise<ChainBuilderContext> {
  const ctx = await initialContext(def, record, chainId);
  for (const s of Object.values(recordedState(record))) addOutputsToContext(ctx, s.artifacts);
  return ctx;
}
