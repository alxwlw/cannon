import { getPackageInfo, loadCannonfile } from '../../helpers';
import { loadHints, makeRead } from './hints';
import { computePending, createReadOnlyRuntime } from './pending';
import { countTransportFailures } from './read';
import { buildReport } from './report';
import { Finding, toRows } from './rows';
import { PlanSources } from './sources';
import { PendingChange, PlanReport } from './types';
import { walkRecord } from './walk';

export interface PlanOptions {
  packageRef: string;
  chainId?: number;
  cannonfile?: string;
  hints?: string;
  depth?: number;
  bytecode: boolean;
}

/**
 * Checks a deployed package record against the chain and, with a cannonfile, lists what a build would change.
 * What it reads from outside comes through `sources`: the chain on one block fixed by the source, and the record and
 * its nested blobs from the storage (`--hints` and `--cannonfile` are files read from disk). It signs nothing and
 * prints nothing: the command prints the report.
 */
export async function plan(o: PlanOptions, sources: PlanSources): Promise<PlanReport> {
  const reader = countTransportFailures(sources.chain);
  if (o.chainId !== undefined && o.chainId !== reader.chainId) {
    throw new Error(`the RPC at the given URL is chain ${reader.chainId}, but --chain-id is ${o.chainId}`);
  }

  const { fullPackageRef, chainId, deployInfo } = await getPackageInfo(
    o.packageRef,
    reader.chainId,
    undefined,
    sources.storage
  );
  if (chainId !== reader.chainId) {
    throw new Error(`the RPC at the given URL is chain ${reader.chainId}, but the package is deployed on chain ${chainId}`);
  }

  const hints = await loadHints(o.hints);

  const walked = await walkRecord(deployInfo, fullPackageRef, {
    chainId,
    reader,
    readBlob: (url) => sources.storage.readBlob(url),
    hints,
    depth: o.depth ?? Infinity,
    bytecode: o.bytecode,
  });

  // enumerations see the walked rows, linked as the report will have them, and may add more
  const read = makeRead(reader);
  const findings: Finding[] = [...walked];
  const seen = toRows(walked);
  for (const [index, enumerate] of (hints.enumerations ?? []).entries()) {
    // a failing enumeration is one error row: the rest of the report stands
    try {
      findings.push({ of: 'enumeration', pkg: fullPackageRef, index, returned: await enumerate({ results: seen, read }) });
    } catch (threw) {
      findings.push({ of: 'enumeration', pkg: fullPackageRef, index, threw });
    }
  }
  const steps = toRows(findings);

  let pending: PendingChange[] = [];
  if (o.cannonfile) {
    const { def } = await loadCannonfile(o.cannonfile);
    const runtime = createReadOnlyRuntime({ chainId, storage: sources.storage });
    pending = await computePending(deployInfo, def, runtime, chainId);
  }

  return buildReport({
    pkg: fullPackageRef,
    chainId,
    block: reader.blockNumber,
    steps,
    pending,
    transportFailures: reader.transportFailures(),
  });
}
