import { CannonStorage } from '@usecannon/builder';
import { getMainLoader } from '../../loader';
import { createDefaultReadRegistry } from '../../registry';
import { resolveCliSettings } from '../../settings';
import { createChainReader, PinnedChain } from './read';

/**
 * What `plan()` reads from outside besides files: the chain, every read on one block, and the storage the record, the
 * nested blobs and whatever the pending runtime reads come from.
 */
export interface PlanSources {
  chain: PinnedChain;
  storage: CannonStorage;
}

/** The sources of the command: the RPC at `rpcUrl`, and the registry and loaders of the CLI settings. */
export async function liveSources(o: { rpcUrl: string; block?: bigint }): Promise<PlanSources> {
  const chain = await createChainReader(o.rpcUrl, { block: o.block });
  // the settings are memoized and shared: a copy without the key, the cached object is not touched
  const cliSettings = { ...resolveCliSettings(), privateKey: undefined };
  const storage = new CannonStorage(await createDefaultReadRegistry(cliSettings), getMainLoader(cliSettings));
  return { chain, storage };
}
