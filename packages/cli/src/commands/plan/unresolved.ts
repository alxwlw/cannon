import _ from 'lodash';
import * as viem from 'viem';
import { promises as fs } from 'node:fs';
import { ChainArtifacts, ChainDefinition, DeploymentInfo } from '@usecannon/builder';
import { stepContexts } from './context';
import { kindOf } from './kind';
import type { Verdict } from './rows';

export type Anchors = Readonly<Record<string, viem.Address>>;

const ROOT_KEY = /^contracts\.[^.]+$/;
const NESTED_KEY = /^imports\.[^.]+(\.imports\.[^.]+)*\.contracts\.[^.]+$/;

/**
 * `--anchors`: a JSON object of context paths to addresses (a mixed-case one with its EIP-55 checksum), given back
 * checksummed; no file — no anchors.
 */
export async function loadAnchors(file?: string): Promise<Anchors> {
  if (!file) return {};
  let json: unknown;
  try {
    json = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (e) {
    throw new Error(`anchors ${file}: ${e instanceof SyntaxError ? 'not JSON' : (e as Error).message}`);
  }
  if (!_.isPlainObject(json)) throw new Error(`anchors ${file}: not a JSON object`);

  const out: Record<string, viem.Address> = {};
  for (const [key, value] of Object.entries(json as Record<string, unknown>)) {
    if (!ROOT_KEY.test(key) && !NESTED_KEY.test(key)) {
      throw new Error(`anchors ${file}: ${key}: not a contracts.<Name> or imports.<label>…contracts.<Name> path`);
    }
    if (typeof value !== 'string' || !viem.isAddress(value, { strict: false })) {
      throw new Error(`anchors ${file}: ${key}: not an address`);
    }
    // EIP-55: mixed case carries a checksum, all lower or all upper case carries none
    const hex = value.slice(2);
    const mixed = hex !== hex.toLowerCase() && hex !== hex.toUpperCase();
    if (mixed && viem.getAddress(value) !== value) {
      throw new Error(`anchors ${file}: ${key}: mixed-case address with a wrong EIP-55 checksum`);
    }
    out[key] = viem.getAddress(value);
  }
  return out;
}

export interface Resolution {
  /** The synthesized record with anchored addresses in place; a new object, the input is not mutated. */
  record: DeploymentInfo;
  /** Verdicts of root steps known before any read (`WalkOptions.verdicts`). */
  verdicts: Map<string, Verdict>;
}

/** What a step that cannot be trusted passes to its dependents: the step it started at, and why. */
interface Distrust {
  seed: string;
  reason: string;
}

const REPORTED_KINDS = new Set(['deploy', 'router', 'invoke', 'clone']);
const labelOf = (step: string) => step.slice(step.indexOf('.') + 1);

/** `imports.<l>.contracts.<N>` paths of every contract of the nested packages in `artifacts`, recursively. */
function nestedContracts(artifacts: ChainArtifacts, prefix = ''): string[] {
  const out: string[] = [];
  for (const [label, imp] of Object.entries(artifacts.imports ?? {})) {
    const base = `${prefix}imports.${label}`;
    for (const name of Object.keys(imp?.contracts ?? {})) out.push(`${base}.contracts.${name}`);
    out.push(...nestedContracts(imp as ChainArtifacts, `${base}.`));
  }
  return out;
}

/** The root step that produces the anchored contract, or undefined when no step of `def` does. */
function producerOf(def: ChainDefinition, key: string): string | undefined {
  const parts = key.split('.');
  return def.topologicalActions.find((step) => {
    const kind = kindOf(step);
    if (parts[0] === 'contracts') return (kind === 'deploy' || kind === 'router') && labelOf(step) === parts[1];
    return kind === 'clone' && labelOf(step) === parts[1];
  });
}

export async function resolveSynthesis(
  record: DeploymentInfo,
  failed: ReadonlyMap<string, string>,
  anchors: Anchors,
  chainId: number
): Promise<Resolution> {
  const def = new ChainDefinition(record.def);

  // a typo in a key is a refusal, never a silent no-op
  const producers = new Map<string, string>();
  for (const key of Object.keys(anchors)) {
    const step = producerOf(def, key);
    if (!step) throw new Error(`anchor ${key}: no deploy, router or clone step of the cannonfile produces it`);
    producers.set(key, step);
  }

  const resolved = _.cloneDeep(record);
  for (const [key, step] of producers) {
    const artifacts = resolved.state?.[step]?.artifacts;
    // a step that produced nothing on the fork has no address to replace
    if (artifacts && _.has(artifacts, key)) _.set(artifacts, `${key}.address`, anchors[key]);
  }

  const verdicts = new Map<string, Verdict>();
  const distrust = new Map<string, Distrust>();

  for await (const { step, recorded, own, ctx } of stepContexts(def, resolved, chainId)) {
    const kind = kindOf(step);
    const failure = failed.get(step);
    // left out by `chains`, or not rendered: not on the fork, not failed — the walk shows it
    if (!recorded && failure === undefined) continue;

    let found: Distrust | undefined;
    let verdict: Verdict | undefined;

    const upstream = def.getDependencies(step).find((d) => distrust.has(d));
    if (upstream) {
      found = distrust.get(upstream)!;
      verdict = { status: 'unresolved', detail: `depends on ${found.seed}: ${found.reason}` };
    } else if (failure !== undefined) {
      found = { seed: step, reason: `did not run on the fork: ${failure}` };
      verdict = { status: 'unresolved', detail: found.reason };
    } else if (kind === 'deploy' || kind === 'router') {
      let config: { create2?: unknown } | undefined;
      try {
        config = def.getConfig(step, ctx) as { create2?: unknown };
      } catch {
        // a step that does not render has no verdict here: the walk reports it
      }
      if (config && !config.create2) {
        const bare = Object.keys(own.contracts ?? {}).filter((n) => !anchors[`contracts.${n}`]);
        if (bare.length) {
          found = {
            seed: step,
            reason: `not CREATE2 and no anchor for ${bare.map((n) => `contracts.${n}`).join(', ')}`,
          };
          verdict = { status: 'unresolved', detail: found.reason };
        }
      }
    } else if (kind === 'clone') {
      const bare = nestedContracts(own)
        .filter((p) => !anchors[p])
        .sort();
      if (bare.length) {
        found = { seed: step, reason: `nested package built on the fork, no anchor for ${bare.join(', ')}` };
        verdict = { status: 'unresolved', detail: found.reason };
      } else {
        verdicts.set(step, { status: 'unchecked', detail: 'nested package: not walked without a record' });
      }
    } else if (kind === 'invoke') {
      const raw = ((record.def as Record<string, any>)[step.split('.')[0]] ?? {})[labelOf(step)] ?? {};
      if (['var', 'extra', 'factory'].some((k) => !_.isEmpty(raw[k]))) {
        distrust.set(step, { seed: step, reason: 'reads an event emitted on the fork' });
      }
    }

    if (found) distrust.set(step, found);
    if (verdict && REPORTED_KINDS.has(kind)) verdicts.set(step, verdict);
  }

  return { record: resolved, verdicts };
}
