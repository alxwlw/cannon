import _ from 'lodash';
import {
  build,
  CannonLoader,
  CannonStorage,
  ChainBuilderRuntime,
  ChainDefinition,
  ContractArtifact,
  createInitialContext,
  DeploymentInfo,
  Events,
  FallbackRegistry,
  getContentUrl,
  InMemoryRegistry,
  PackageReference,
  RawChainDefinition,
} from '@usecannon/builder';
import { loadCannonfile } from '../../helpers';
import { configureDryRunSigners } from '../../util/build';
import { shortError } from './error';
import type { Fork } from './fork';

export interface Synthesized {
  /** `name:version@preset` of the cannonfile. */
  packageRef: string;
  /** The cannonfile's own raw definition, the state the build left on the fork, the misc of that build. */
  record: DeploymentInfo;
  /**
   * Root steps that did not run on the fork, with the error `build()` reported (`Events.SkipDeploy`). A step that fails
   * inside a `clone` is not a root step: its error is kept under the `clone.<label>` step that ran it, as
   * `<nested step>: <error>` (the first one, when several fail).
   */
  failed: ReadonlyMap<string, string>;
  /** Blobs the synthesis stored (misc, nested deployments) first, then the storage's own. */
  readBlob(url: string): Promise<any>;
}

/**
 * A loader that keeps what is put in memory, under the content URL an IPFS node would return (`clone` checks the misc
 * URL it computes against the one `put` returns), and reads memory first, then the wrapped loader. It never calls the
 * wrapped loader's `put`.
 */
export function memoryLayer(inner: CannonLoader, blobs: Map<string, string>): CannonLoader {
  return {
    getLabel: () => `memory over ${inner.getLabel()}`,
    async put(misc: unknown) {
      const url = await getContentUrl(misc);
      if (url) blobs.set(url, JSON.stringify(misc));
      return url;
    },
    async read(url: string) {
      const blob = blobs.get(url);
      return blob === undefined ? inner.read(url) : JSON.parse(blob);
    },
  };
}

/**
 * Collects the root steps `build()` skipped (`Events.SkipDeploy`) with their errors, as `Synthesized.failed` describes
 * them. The map fills as the build goes on.
 */
export function trackSkipped(runtime: ChainBuilderRuntime): Map<string, string> {
  const failed = new Map<string, string>();
  runtime.on(Events.SkipDeploy, (n: string, err: unknown, depth: number) => {
    if (depth === 0) return void failed.set(n, shortError(err));
    // `derive()` forwards the events of a cloned package one level deeper: they belong to the root step being run
    const root = runtime.currentStep;
    if (!root) throw new Error(`step ${n} was skipped outside of a root step`);
    if (!failed.has(root)) failed.set(root, `${n}: ${shortError(err)}`);
  });
  return failed;
}

/** A deep copy of the definition whose `deploy.*` and `router.*` steps continue over a contract already at the CREATE2 address. */
export function continueOnExisting(raw: RawChainDefinition): RawChainDefinition {
  const patched = _.cloneDeep(raw) as any;
  for (const kind of ['deploy', 'router']) {
    for (const step of Object.values<any>(patched[kind] ?? {})) step.ifExists = 'continue';
  }
  return patched;
}

/**
 * Builds the cannonfile from scratch on the fork, with the builder's own `build()`, and returns the result as a record
 * of the registry's shape. Nothing is written outside memory and nothing is sent to the live chain: the blob store and
 * the registry are memory over the given ones, and every signer is an impersonated account of the fork.
 */
export async function synthesizeRecord(a: {
  cannonfile: string;
  chainId: number;
  fork: Fork;
  storage: CannonStorage;
  getArtifact: (name: string) => Promise<ContractArtifact>;
}): Promise<Synthesized> {
  const { def, name, version, preset } = await loadCannonfile(a.cannonfile);

  // the definition resolves its dependencies, and so the template accesses nothing defines, on first use
  def.initializeComputedDependencies();
  if (def.danglingDependencies.size) {
    const lines = Array.from(def.danglingDependencies).map((v) => {
      const i = v.indexOf(':');
      return `${v.slice(0, i)} in ${v.slice(i + 1)}`;
    });
    throw new Error(
      `Unknown template access found. Please ensure the following references are defined:\n${lines.join('\n')}`
    );
  }

  const raw = def.toJson();
  const patched = new ChainDefinition(continueOnExisting(raw), true);

  const blobs = new Map<string, string>();
  const loaders = _.mapValues(a.storage.loaders, (l) => memoryLayer(l, blobs));
  const registry = new FallbackRegistry([new InMemoryRegistry(), a.storage.registry]);
  const storage = new CannonStorage(registry, loaders, a.storage.defaultLoaderScheme);

  const runtime = new ChainBuilderRuntime(
    {
      provider: a.fork.client,
      chainId: a.chainId,
      getArtifact: a.getArtifact,
      ...configureDryRunSigners(a.fork.client, undefined),
      snapshots: false,
      allowPartialDeploy: true,
    },
    registry,
    loaders,
    a.storage.defaultLoaderScheme
  );
  const failed = trackSkipped(runtime);

  const state = await build(runtime, patched, {}, await createInitialContext(patched, {}, a.chainId, {}));
  const miscUrl = await runtime.recordMisc();
  if (!miscUrl) throw new Error('the misc of the synthesized build was not stored');

  const record: DeploymentInfo = {
    generator: 'cannon plan-recordless',
    timestamp: Math.floor(Date.now() / 1000),
    def: raw,
    options: {},
    meta: {},
    state,
    miscUrl,
    chainId: a.chainId,
    status: failed.size ? 'partial' : 'complete',
  };

  return {
    packageRef: new PackageReference(`${name}:${version}@${preset}`).fullPackageRef,
    record,
    failed,
    readBlob: (url: string) => storage.readBlob(url),
  };
}
