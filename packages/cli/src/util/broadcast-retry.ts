import { yellowBright } from 'chalk';
import * as viem from 'viem';
import { warnSpinner } from './console';

/**
 * Prints one retried transaction broadcast. Shared by the build steps (through the runtime event, which also passes
 * the step depth) and by the registry writes (through the `onRetry` option of `OnChainRegistry`, which has no depth).
 */
export function printBroadcastRetry(attempt: number, maxAttempts: number, err: unknown, depth = 0): void {
  const reason = err instanceof viem.BaseError ? err.shortMessage : String(err);
  warnSpinner(
    yellowBright(
      `${'  '.repeat(depth)}  ⚠️  Transaction broadcast failed (attempt ${attempt}/${maxAttempts}), retrying: ${reason}`
    )
  );
}
