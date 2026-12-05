import * as viem from 'viem';
import {
  ChainArtifacts,
  ChainBuilderContext,
  ChainDefinition,
  ContractData,
  DeploymentInfo,
  getContractDefinitionFromPath,
  getContractFromPath,
} from '@usecannon/builder';
import { ByteRange, compareCode } from './bytecode';
import { recordContext, recordedState, stepContexts } from './context';
import { shortError } from './error';
import { HintsModule, isSkipped } from './hints';
import { kindOf } from './kind';
import { checkOrphan } from './orphan';
import { ChainReader } from './read';
import { Finding, Subject, Verdict } from './rows';
import { RecordedEvents } from './types';
import { checkSetter } from './setter';

export interface WalkOptions {
  chainId: number;
  reader: ChainReader;
  readBlob: (url: string) => Promise<any>;
  hints: HintsModule;
  /** How many levels of nested packages (`clone` imports) to walk into. */
  depth: number;
  /** false: no deployed bytecode rows, and the package's misc blob is never read. */
  bytecode: boolean;
  /** Verdicts of the root package's steps known before any read, by step name (`<kind>.<label>`). */
  verdicts?: ReadonlyMap<string, Verdict>;
}

type Artifact = { deployedBytecode?: string; immutableReferences?: unknown };
/** The rendered fields this walker reads; `getConfig` returns the action's own config type. */
type StepConfig = { chains?: number[]; target?: string | string[]; func?: string; args?: unknown[]; abi?: string };

const NOT_EXECUTED = 'declared, not in record (never executed)';
const PULLED = 'pulled package — not checked';
const BEYOND_DEPTH = 'nested package beyond --depth';

const byteLength = (hex: string | undefined) => (hex ? hex.replace(/^0x/i, '').length / 2 : null);

/** Forge `immutableReferences` (`{ [astId]: [{ start, length }] }`) flattened; undefined when the artifact has none. */
function immutableRangesOf(artifact: Artifact | undefined): ByteRange[] | undefined {
  const refs = artifact?.immutableReferences;
  if (!refs || typeof refs !== 'object') return undefined;
  return Object.values(refs as Record<string, ByteRange[]>).flat();
}

/**
 * Checks every step of a deployment record against the chain the reader is pinned to, and walks into the packages
 * it cloned. A pulled package is someone else's deployment: it is neither walked nor checked, its step is one
 * `unchecked` row, as is a clone step past `depth`.
 * Never throws because of one step: a step that cannot be rendered or checked is an `error` row.
 * Returns findings, not rows (`toRows` makes the rows); the findings of a cloned package stand at its `clone` step,
 * where `build()` runs it.
 */
export async function walkRecord(record: DeploymentInfo, pkgPath: string, opts: WalkOptions): Promise<Finding[]> {
  const findings: Finding[] = [];
  await walkPackage(record, pkgPath, opts.depth, opts, findings, new Set(), opts.verdicts);
  return findings;
}

async function walkPackage(
  record: DeploymentInfo,
  pkg: string,
  depth: number,
  opts: WalkOptions,
  rows: Finding[],
  seen: Set<string>,
  verdicts?: ReadonlyMap<string, Verdict>
): Promise<void> {
  let def: ChainDefinition;
  let steps: string[];
  try {
    def = new ChainDefinition(record.def);
    steps = def.topologicalActions;
  } catch (e) {
    rows.push({ of: 'package', pkg, verdict: { status: 'error', detail: `definition: ${shortError(e)}` } });
    return;
  }

  let misc: Promise<Record<string, Artifact>> | undefined;
  const loadMisc = () => (misc ??= readMisc(record, opts));

  for await (const { step: n, recorded, own, ctx } of stepContexts(def, record, opts.chainId)) {
    const kind = kindOf(n);
    const step = (verdict: Verdict): Finding => ({ of: 'step', pkg, step: n, verdict });
    const notExecuted = () => step({ status: 'unchecked', detail: NOT_EXECUTED });
    if (isSkipped(opts.hints, n)) {
      rows.push(step({ status: 'skipped' }));
      continue;
    }

    // a verdict known before any read; the root package alone has them
    const known = verdicts?.get(n);
    let cfg: StepConfig;
    try {
      cfg = def.getConfig(n, ctx);
    } catch (e) {
      if (known) rows.push(step(known));
      else rows.push(recorded ? step({ status: 'error', detail: `render: ${shortError(e)}` }) : notExecuted());
      continue;
    }
    // `build()` skips such a step without recording it, so its absence is not news
    if (cfg.chains && !cfg.chains.includes(opts.chainId)) continue;
    if (known) {
      rows.push(step(known));
      continue;
    }
    if (!recorded) {
      rows.push(notExecuted());
      continue;
    }

    if (kind === 'invoke') {
      rows.push(...(await checkInvoke(n, cfg, ctx, own.txns ?? {})));
    } else if (kind === 'clone') {
      if (depth > 0) {
        // the rows of the cloned package stand here, where `build()` runs the clone
        for (const [name, imp] of Object.entries(own.imports ?? {})) if (imp?.url) await walkImport(name, imp.url);
      } else {
        rows.push(step({ status: 'unchecked', detail: BEYOND_DEPTH }));
      }
    } else if (kind === 'pull') {
      // a pulled package is someone else's deployment, its drift is not this package's: one row, no walk
      rows.push(step({ status: 'unchecked', detail: PULLED }));
    } else if (opts.bytecode) {
      for (const [name, c] of Object.entries(own.contracts ?? {})) rows.push(await checkCode(n, name, c));
    }
  }

  const declared = new Set(steps);
  const state = recordedState(record);
  const orphans = Object.keys(state).filter((n) => !declared.has(n));
  if (orphans.length) {
    const all = await recordContext(def, record, opts.chainId);
    for (const n of orphans) {
      rows.push(
        ...(await checkOrphan({
          pkg,
          step: n,
          artifacts: state[n].artifacts,
          ctx: all,
          reader: opts.reader,
          hints: opts.hints,
        }))
      );
    }
  }

  async function walkImport(name: string, url: string): Promise<void> {
    if (seen.has(url)) return;
    seen.add(url);
    const sub = `${pkg}.${name}`;
    const fail = (detail: string) => rows.push({ of: 'package', pkg: sub, verdict: { status: 'error', detail } });
    let child: DeploymentInfo | null;
    try {
      child = await opts.readBlob(url);
    } catch (e) {
      fail(`read ${url}: ${shortError(e)}`);
      return;
    }
    if (!child) {
      fail(`read ${url}: not found`);
      return;
    }
    // `clone` builds on this chain, so only a foreign or edited record lands here: its addresses mean nothing on this one
    if (typeof child.chainId === 'number' && child.chainId !== opts.chainId) {
      rows.push({
        of: 'package',
        pkg: sub,
        verdict: { status: 'unchecked', detail: `deployed on chain ${child.chainId}, not on ${opts.chainId}` },
      });
      return;
    }
    await walkPackage(child, sub, depth - 1, opts, rows, seen);
  }

  async function checkInvoke(
    n: string,
    cfg: StepConfig,
    ctx: ChainBuilderContext,
    txns: NonNullable<ChainArtifacts['txns']>
  ): Promise<Finding[]> {
    const step = (verdict: Verdict, subject: Subject = {}): Finding => ({
      of: 'step',
      pkg,
      step: n,
      verdict,
      ...subject,
    });
    const targets = typeof cfg.target === 'string' ? [cfg.target] : cfg.target ?? [];
    let customAbi: viem.Abi | null;
    try {
      customAbi = resolveAbi(cfg.abi, ctx);
    } catch (e) {
      return [step({ status: 'error', detail: `abi: ${shortError(e)}` })];
    }
    const label = n.split('.')[1];
    const out: Finding[] = [];
    for (const t of targets) {
      // `build()` names the transaction of each target this way
      const events: RecordedEvents = txns[targets.length === 1 ? label : `${label}_${t}`]?.events ?? {};
      try {
        out.push(await checkTarget(n, t, cfg, customAbi, ctx, events));
      } catch (e) {
        out.push(step({ status: 'error', detail: `target ${t}: ${shortError(e)}` }));
      }
    }
    return out;
  }

  async function checkTarget(
    n: string,
    t: string,
    cfg: StepConfig,
    customAbi: viem.Abi | null,
    ctx: ChainBuilderContext,
    events: RecordedEvents
  ): Promise<Finding> {
    const step = (verdict: Verdict): Finding => ({ of: 'step', pkg, step: n, verdict });
    let contract: { address: viem.Address; abi: viem.Abi };
    if (viem.isAddress(t)) {
      if (!customAbi) return step({ status: 'error', detail: `target ${t}: an address target needs abi` });
      contract = { address: viem.getAddress(t), abi: customAbi };
    } else {
      const found = getContractFromPath(ctx, t);
      if (!found) return step({ status: 'error', detail: `target ${t} not found` });
      contract = { address: found.address, abi: customAbi ?? found.abi };
    }

    const found = await checkSetter(
      { step: n, target: { name: t, ...contract }, call: { func: cfg.func ?? '', args: cfg.args ?? [] }, events },
      opts
    );
    return { of: 'step', pkg, step: n, ...found };
  }

  async function checkCode(n: string, name: string, c: ContractData): Promise<Finding> {
    const subject = { target: { name, address: c.address } };
    const found = (verdict: Verdict): Finding => ({ of: 'step', pkg, step: n, verdict, ...subject });
    try {
      const artifacts = await loadMisc();
      const art = artifacts[`${c.sourceName}:${c.contractName}`] ?? artifacts[c.contractName] ?? artifacts[name];
      const code = await opts.reader.getCode(c.address);
      const comparison = compareCode(code, art?.deployedBytecode, immutableRangesOf(art), c.linkedLibraries);
      return found({ status: 'code', comparison, expected: byteLength(art?.deployedBytecode), actual: byteLength(code) });
    } catch (e) {
      return found({ status: 'error', detail: shortError(e) });
    }
  }
}

/** The ABI of `cfg.abi` as the builder resolves it: a JSON array, else the ABI of a contract at that path. */
function resolveAbi(abi: string | undefined, ctx: ChainBuilderContext): viem.Abi | null {
  if (typeof abi !== 'string') return null;
  if (abi.trimStart().startsWith('[')) return JSON.parse(abi);
  return getContractDefinitionFromPath(ctx, abi)?.abi ?? null;
}

async function readMisc(record: DeploymentInfo, opts: WalkOptions): Promise<Record<string, Artifact>> {
  if (!record.miscUrl) return {};
  let blob: { artifacts?: Record<string, Artifact> } | null;
  try {
    blob = await opts.readBlob(record.miscUrl);
  } catch (e) {
    throw new Error(`misc ${record.miscUrl}: ${shortError(e)}`);
  }
  if (!blob) throw new Error(`misc ${record.miscUrl}: not found`);
  return blob.artifacts ?? {};
}
