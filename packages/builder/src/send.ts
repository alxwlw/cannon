/**
 * The single entry into the send pipeline of the builder. Steps, the create2 bootstrap and the on-chain store reach
 * `sendTransaction` here through `ChainBuilderRuntime.sendTransaction`, the registry writes call it
 * directly: it translates gas settings into fees and hands the request to `broadcastTransaction` (nonce, retry,
 * idempotency, sealed receipt).
 */
import * as viem from 'viem';
import { BroadcastContext, BroadcastFees, BroadcastPolicy, broadcastTransaction, BroadcastRequestBase } from './broadcast';
import type { CannonSigner } from './types';

export type GasSettings = { gasPrice?: bigint; gasFee?: bigint; priorityGasFee?: bigint };

export type SendContext = {
  signer: CannonSigner;
  provider: viem.PublicClient;
  policy?: BroadcastPolicy;
  gas?: GasSettings;
  onRetry?: BroadcastContext['onRetry'];
};

// EIP-1559 settings win over a legacy gasPrice; without settings the node picks the fees
function feesFor(gas: GasSettings | undefined): BroadcastFees {
  if (gas?.gasFee || gas?.priorityGasFee) {
    return { maxFeePerGas: gas.gasFee, maxPriorityFeePerGas: gas.priorityGasFee };
  }
  if (gas?.gasPrice) {
    return { gasPrice: gas.gasPrice };
  }
  return {};
}

export async function sendTransaction(ctx: SendContext, request: BroadcastRequestBase): Promise<viem.TransactionReceipt> {
  const { signer, provider, policy, gas, onRetry } = ctx;
  return broadcastTransaction({ signer, provider, policy, onRetry }, { ...request, ...feesFor(gas) });
}
