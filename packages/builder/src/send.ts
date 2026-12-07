/**
 * The single entry into the send pipeline of the builder. Steps, the create2 bootstrap and the on-chain store reach
 * `sendTransaction` here through `ChainBuilderRuntime.sendTransaction`, the registry writes call it
 * directly: it translates gas settings into fees and hands the request to `broadcastTransaction` (nonce, retry,
 * idempotency, sealed receipt). Steps enter through `chooseSigner` and `sendConfirmed`: the signer of the step, its
 * gas limit, the status of the receipt and the block after it are handled here, not in each step.
 */
import * as viem from 'viem';
import {
  BroadcastContext,
  BroadcastFees,
  BroadcastPolicy,
  broadcastTransaction,
  BroadcastRequestBase,
  parseGasLimit,
} from './broadcast';
import { CannonError } from './error';
import { getBlockRetried } from './helpers';
import type { ChainBuilderRuntime } from './runtime';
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

export type StepRuntime = Pick<ChainBuilderRuntime, 'provider' | 'getSigner' | 'getDefaultSigner' | 'sendTransaction'>;

// the default signer address of a dry run derives from the transaction and the salt, so a step passes the same seed it
// always did
export type DefaultSignerSeed = { txn: Omit<viem.SendTransactionParameters, 'account' | 'chain'>; salt?: string };
export type SignerChoice = { from?: string; seed?: DefaultSignerSeed };
export type Signing = CannonSigner | SignerChoice;
export type ConfirmedTransaction = { receipt: viem.TransactionReceipt; block: viem.Block };

export async function chooseSigner(runtime: StepRuntime, choice: SignerChoice): Promise<CannonSigner> {
  if (choice.from) return runtime.getSigner(choice.from as viem.Address);
  return runtime.getDefaultSigner(choice.seed?.txn ?? {}, choice.seed?.salt);
}

// sends one transaction of a step and returns it confirmed: a reverted receipt is an error, the block comes with a retry
export async function sendConfirmed(
  runtime: StepRuntime,
  signing: Signing,
  request: Omit<BroadcastRequestBase, 'gas'>,
  gasLimit?: string
): Promise<ConfirmedTransaction> {
  const gas = parseGasLimit(gasLimit);
  const signer = 'wallet' in signing ? signing : await chooseSigner(runtime, signing);
  const receipt = await runtime.sendTransaction(signer, { ...request, gas });
  if (receipt.status !== 'success') {
    throw new CannonError(`transaction ${receipt.transactionHash} reverted`, 'TRANSACTION_REVERTED');
  }
  const block = await getBlockRetried(runtime.provider, receipt.blockHash);
  return { receipt, block };
}
