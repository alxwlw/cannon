import Debug from 'debug';
import promiseRetry from 'promise-retry';
import * as viem from 'viem';
import { createNonceManager, jsonRpc } from 'viem/nonce';
import type { CannonSigner } from './types';

const debug = Debug('cannon:builder:broadcast');

export type BroadcastPolicy = {
  // number of re-sends after the first failed attempt; 0 disables retries
  retries: number;
  // delay before the first retry, in milliseconds
  minTimeout: number;
  // exponential backoff factor applied between retries
  factor: number;
  // how long a receipt may keep reporting a placeholder block hash before the send is given up, in
  // milliseconds — see waitForSealedReceipt. Defaults to DEFAULT_BROADCAST_POLICY.sealTimeout.
  sealTimeout?: number;
};

export const DEFAULT_BROADCAST_POLICY: BroadcastPolicy = { retries: 3, minTimeout: 250, factor: 2, sealTimeout: 60_000 };

// MegaETH answers eth_getTransactionReceipt for a preconfirmed transaction with a block hash of all
// `F`: the transaction landed, but its block is not sealed yet and no eth_getBlockByHash resolves that
// hash — ever. The real hash shows up on a later receipt read, usually within a second or two.
const PLACEHOLDER_BLOCK_HASH = /^0xf{64}$/i;

// polling for the sealed receipt backs off from the policy's minTimeout but never sleeps longer than this
const MAX_SEAL_POLL_MS = 1_000;

// only the exact placeholder counts; a receipt without a block hash (unit doubles) is treated as sealed
function isPreconfirmedReceipt(receipt: Pick<viem.TransactionReceipt, 'blockHash'> | undefined): boolean {
  return PLACEHOLDER_BLOCK_HASH.test(receipt?.blockHash ?? '');
}

// fee fields mirror viem's discriminated request type: a transaction is either legacy (gasPrice) or
// EIP-1559 (maxFeePerGas / maxPriorityFeePerGas), never both
export type BroadcastFees =
  | { gasPrice?: bigint; maxFeePerGas?: undefined; maxPriorityFeePerGas?: undefined }
  | { gasPrice?: undefined; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint };

// account, chain and nonce belong to the pipeline; callers never set them. `to` is null for contract
// creation, matching viem's TransactionRequest.
export type BroadcastRequestBase = {
  to?: viem.Address | null;
  data?: viem.Hex;
  value?: bigint;
  gas?: bigint;
};

export type BroadcastRequest = BroadcastRequestBase & BroadcastFees;

export type BroadcastContext = {
  signer: CannonSigner;
  provider: viem.PublicClient;
  policy?: BroadcastPolicy;
  // called before each retry (never after the final failure)
  onRetry?: (attempt: number, maxAttempts: number, err: unknown) => void;
};

// everything viem fills in by default except the nonce. The nonce is assigned exactly once per logical
// send: local accounts consume it from their nonce manager (which never hands out a nonce lower than
// the last one it issued, so a stale replica answering an already-used count is harmless — except for a
// nonce that `broadcastSigned` handed back, see the registry below) and keep it across retries; json-rpc
// accounts leave it to the node.
const PREPARE_PARAMETERS: viem.PrepareTransactionRequestParameterType[] = ['chainId', 'fees', 'gas', 'type'];

// cannonfile `overrides.gasLimit` is a decimal string; viem expects `gas` as a bigint
export function parseGasLimit(gasLimit: string | undefined): bigint | undefined {
  if (!gasLimit) return undefined;
  if (!/^\d+$/.test(gasLimit)) {
    throw new Error(`overrides.gasLimit must be a non-negative integer string, got "${gasLimit}"`);
  }
  return BigInt(gasLimit);
}

// viem types the request as a discriminated union on the fee model, so the fee fields are attached
// per branch instead of being spread blindly
function toPrepareParameters(
  request: BroadcastRequest,
  account: viem.Account | viem.Address,
  chain: viem.Chain | undefined
) {
  const base = {
    account,
    chain,
    to: request.to,
    data: request.data,
    value: request.value,
    gas: request.gas,
    parameters: PREPARE_PARAMETERS,
  };
  if (request.gasPrice !== undefined) {
    return { ...base, type: 'legacy' as const, gasPrice: request.gasPrice };
  }
  if (request.maxFeePerGas !== undefined || request.maxPriorityFeePerGas !== undefined) {
    return {
      ...base,
      type: 'eip1559' as const,
      maxFeePerGas: request.maxFeePerGas,
      maxPriorityFeePerGas: request.maxPriorityFeePerGas,
    };
  }
  return base;
}

function isUserRejection(err: unknown): boolean {
  return err instanceof viem.BaseError && !!err.walk((e) => e instanceof viem.UserRejectedRequestError);
}

// viem's request type discriminates the fee model the same way `toPrepareParameters` does; a signed
// transaction is attached the fee fields already resolved on `prepared` instead of spreading blindly
function toSignParameters(
  prepared: Awaited<ReturnType<viem.PublicClient['prepareTransactionRequest']>>,
  nonce: number,
  account: viem.LocalAccount,
  chain: viem.Chain | undefined
) {
  const base = {
    account,
    chain,
    nonce,
    to: prepared.to,
    data: prepared.data,
    value: prepared.value,
    gas: prepared.gas,
    chainId: prepared.chainId,
  };
  if (prepared.type === 'legacy') {
    return { ...base, type: 'legacy' as const, gasPrice: prepared.gasPrice };
  }
  return {
    ...base,
    type: 'eip1559' as const,
    maxFeePerGas: prepared.maxFeePerGas,
    maxPriorityFeePerGas: prepared.maxPriorityFeePerGas,
  };
}

// Sends one transaction through the single live-broadcast path of the builder and resolves with its
// receipt. Local accounts (private-key signers) are signed here so that a retry re-broadcasts the exact
// same nonce, taken from the account's own nonce manager or, when it has none, from the manager of the
// pipeline for this provider; json-rpc accounts (Frame, anvil impersonation) are sent through the wallet and retried as-is
// — see the caveat on broadcastViaWallet below, which still applies only to that path. Deterministic
// failures (reverts) fail identically on each attempt and surface the last error. An explicit user
// rejection (EIP-1193 code 4001) is never retried.
export async function broadcastTransaction(
  ctx: BroadcastContext,
  request: BroadcastRequest
): Promise<viem.TransactionReceipt> {
  const account = ctx.signer.wallet.account ?? ctx.signer.address;
  const hash =
    typeof account !== 'string' && account.type === 'local'
      ? await broadcastSigned(ctx, request, account)
      : await broadcastViaWallet(ctx, request, account);

  return waitForSealedReceipt(ctx, await ctx.provider.waitForTransactionReceipt({ hash }));
}

// A receipt that still carries the placeholder block hash is re-read until the node reports the sealed
// block, and the re-read receipt is what gets returned: every field the steps consume afterwards
// (logs, blockNumber, blockHash) then comes from the sealed state. Without this the steps asked for
// the block by the placeholder hash, got BlockNotFoundError and recorded the operation as skipped even
// though it had executed — the state Cannon could not repair on the next build. A receipt that goes
// missing while polling counts as still pending. Gives up after the policy's sealTimeout with an error
// naming the hash, which is the one line the operator sees inside `Skipping [...]`.
async function waitForSealedReceipt(
  ctx: BroadcastContext,
  receipt: viem.TransactionReceipt
): Promise<viem.TransactionReceipt> {
  if (!isPreconfirmedReceipt(receipt)) return receipt;

  const policy = ctx.policy ?? DEFAULT_BROADCAST_POLICY;
  const sealTimeout = policy.sealTimeout ?? DEFAULT_BROADCAST_POLICY.sealTimeout!;
  const hash = receipt.transactionHash;
  const started = Date.now();
  let delay = policy.minTimeout;
  let reads = 0;

  debug(`receipt ${hash} reports the placeholder block hash; waiting up to ${sealTimeout} ms for its block to seal`);

  for (;;) {
    const elapsed = Date.now() - started;
    if (elapsed >= sealTimeout) {
      throw new Error(
        `transaction ${hash} still reports the placeholder block hash after ${elapsed} ms and ${reads} receipt re-reads; the node has not sealed its block`
      );
    }

    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, sealTimeout - elapsed)));
    delay = Math.min(delay * policy.factor, MAX_SEAL_POLL_MS);
    reads++;

    try {
      const fresh = await ctx.provider.getTransactionReceipt({ hash });
      if (!isPreconfirmedReceipt(fresh)) {
        debug(`receipt ${hash} sealed in block ${fresh.blockHash} after ${Date.now() - started} ms`);
        return fresh;
      }
    } catch (err) {
      if (!(err instanceof viem.TransactionReceiptNotFoundError)) throw err;
      debug(`receipt ${hash} not found while waiting for its block to seal; treating it as still pending`);
    }
  }
}

// Nonces handed back by exhausted sends, per nonce manager and `${address}.${chainId}` (the key viem's
// manager uses). The viem manager cannot take an issued nonce back: `reset` clears only its delta and
// promise maps, not the last nonce it issued, so for N > 0 (viem skips the check at 0) its next `consume`
// would answer N + 1 and the send would wait for N forever. A handed-back nonce stays here until the
// next send of the same manager, address and chain takes it.
const handedBackNonces = new WeakMap<viem.NonceManager, Map<string, Set<number>>>();

// The nonce manager of the pipeline for a local account that carries none of its own (the signers of
// `hardhat-cannon` are built that way), one per provider object. The key is the provider, not the address:
// a nonce floor must not outlive the node it was counted on (a fork, a restarted node), and
// `runtime.derive` hands the same provider to its children, so they share the manager of their parent.
const pipelineNonceManagers = new WeakMap<viem.PublicClient, viem.NonceManager>();

function nonceManagerFor(account: viem.LocalAccount, provider: viem.PublicClient): viem.NonceManager {
  if (account.nonceManager) return account.nonceManager;
  let manager = pipelineNonceManagers.get(provider);
  if (!manager) {
    manager = createNonceManager({ source: jsonRpc() });
    pipelineNonceManagers.set(provider, manager);
  }
  return manager;
}

function handBackNonce(manager: viem.NonceManager, address: viem.Address, chainId: number, nonce: number): void {
  let byKey = handedBackNonces.get(manager);
  if (!byKey) {
    byKey = new Map();
    handedBackNonces.set(manager, byKey);
  }
  const key = `${address}.${chainId}`;
  const nonces = byKey.get(key) ?? new Set<number>();
  nonces.add(nonce);
  byKey.set(key, nonces);
}

async function takeNonce(
  manager: viem.NonceManager,
  address: viem.Address,
  chainId: number,
  provider: viem.PublicClient
): Promise<number> {
  const nonces = handedBackNonces.get(manager)?.get(`${address}.${chainId}`);
  if (nonces && nonces.size > 0) {
    const pending = await provider.getTransactionCount({ address, blockTag: 'pending' });
    // a nonce below the pending count was taken by someone else, or one of its variants did arrive
    for (const handedBack of nonces) {
      if (handedBack < pending) nonces.delete(handedBack);
    }
    if (nonces.size > 0) {
      const lowest = Math.min(...nonces);
      nonces.delete(lowest);
      return lowest;
    }
  }
  return manager.consume({ address, chainId, client: provider });
}

// Local accounts: sign and broadcast the raw transaction locally. Every attempt re-prepares on the
// provider (fresh gas and fees), but the nonce is taken once — from the handed-back registry above,
// else from the account's nonce manager, or the pipeline's manager for this provider when it has none — on whichever attempt
// first prepares successfully, and reused unchanged after that, so a prepare failure never consumes a
// nonce. Before every retry the node is asked whether one of the variants signed for this nonce is
// already known (the RPC may have accepted it and lost the reply); if so, that hash is awaited
// instead of re-sending. One nonce per logical send means at most one variant can ever execute — a
// retry can neither double-execute a step nor leave a nonce gap behind. A build with
// allowPartialDeploy goes on in the same process, so a send that exhausted its attempts while the
// node knows none of its variants hands its nonce back: the next send of the same account takes it,
// unless the node's pending count has already passed it, and then the manager issues the next one.
// Only a lookup that answered "not found" for every signed variant counts as "knows none"; a failed
// lookup keeps the nonce consumed. The guard is the node's pending count, so a lagging replica that
// answers not-found for an accepted variant and a stale count too makes the next send collide with it
// at the same nonce.
async function broadcastSigned(
  ctx: BroadcastContext,
  request: BroadcastRequest,
  account: viem.LocalAccount
): Promise<viem.Hash> {
  const { signer, provider } = ctx;
  const policy = ctx.policy ?? DEFAULT_BROADCAST_POLICY;
  const maxAttempts = policy.retries + 1;
  const manager = nonceManagerFor(account, provider);
  if (!account.nonceManager) {
    debug(`account ${account.address} has no nonce manager of its own; the nonce is kept by the manager of the pipeline`);
  }

  let nonce: number | undefined;
  let chainId: number | undefined;
  const signedHashes: viem.Hash[] = [];

  return promiseRetry(
    { retries: policy.retries, minTimeout: policy.minTimeout, factor: policy.factor },
    async (retry, attempt) => {
      try {
        // prepared fresh on every attempt: a retry picks up current gas and fees
        const prepared = await provider.prepareTransactionRequest(toPrepareParameters(request, account, provider.chain));

        // the nonce is taken once per logical send and reused by every later attempt, so at most one of
        // the signed variants can ever execute
        if (nonce === undefined) {
          chainId = prepared.chainId ?? (await provider.getChainId());
          nonce = await takeNonce(manager, account.address, chainId, provider);
        }

        const serialized = await signer.wallet.signTransaction(
          toSignParameters(prepared, nonce, account, signer.wallet.chain)
        );
        const hash = viem.keccak256(serialized);
        signedHashes.push(hash);

        await provider.sendRawTransaction({ serializedTransaction: serialized });
        return hash;
      } catch (err) {
        debug(`broadcast attempt ${attempt}/${maxAttempts} failed${nonce === undefined ? '' : ` (nonce ${nonce})`}:`, err);

        const { known, allNotFound } = await findKnownTransaction(provider, signedHashes);
        if (known) {
          debug(`transaction ${known} (nonce ${nonce}) is already known to the node; awaiting it instead of re-sending`);
          return known;
        }

        if (attempt === maxAttempts && allNotFound && nonce !== undefined && chainId !== undefined) {
          handBackNonce(manager, account.address, chainId, nonce);
        }

        if (attempt < maxAttempts) ctx.onRetry?.(attempt, maxAttempts, err);
        return retry(err);
      }
    }
  );
}

// json-rpc accounts: the node assigns the nonce on every send, so a retry simply prepares and sends
// again. Caveat: if an earlier attempt actually reached the node before failing locally (a lost response,
// a timeout), the wallet can prompt the signer a second time and the node can end up with two accepted
// transactions at different nonces for the same logical send — unlike the local-account path above,
// retries here are not idempotent.
async function broadcastViaWallet(
  ctx: BroadcastContext,
  request: BroadcastRequest,
  account: viem.Account | viem.Address
): Promise<viem.Hash> {
  const { signer, provider } = ctx;
  const policy = ctx.policy ?? DEFAULT_BROADCAST_POLICY;
  const maxAttempts = policy.retries + 1;

  return promiseRetry(
    { retries: policy.retries, minTimeout: policy.minTimeout, factor: policy.factor },
    async (retry, attempt) => {
      try {
        const prepared = await provider.prepareTransactionRequest(toPrepareParameters(request, account, provider.chain));
        // prepare can hand back both fee models: a viem that fills the request through eth_fillTransaction
        // (2.51.3 does, 2.30.1 does not) copies the node's gasPrice next to maxFeePerGas /
        // maxPriorityFeePerGas. The node gets the one the prepared type names, as toSignParameters does for
        // local accounts; anvil 1.9.0 rejects a request carrying both with -32602 (1.8.1 accepted it).
        const fees =
          prepared.type === 'legacy'
            ? { maxFeePerGas: undefined, maxPriorityFeePerGas: undefined }
            : { gasPrice: undefined };
        return await signer.wallet.sendTransaction({ ...prepared, ...fees, account, chain: signer.wallet.chain });
      } catch (err) {
        if (isUserRejection(err)) throw err;

        debug(`broadcast attempt ${attempt}/${maxAttempts} failed:`, err);

        if (attempt < maxAttempts) ctx.onRetry?.(attempt, maxAttempts, err);
        return retry(err);
      }
    }
  );
}

// Returns `known` (the first of the given hashes the node already knows, pending or mined, or null)
// and `allNotFound`. A lookup failure other than "not found" is logged and treated as unknown: if the
// RPC is really down, the retried send reports it. allNotFound is true only when every lookup
// answered "not found": a failed lookup proves nothing, so the nonce of a last attempt is then not
// handed back.
async function findKnownTransaction(
  provider: viem.PublicClient,
  hashes: viem.Hash[]
): Promise<{ known: viem.Hash | null; allNotFound: boolean }> {
  let allNotFound = true;
  for (const hash of hashes) {
    try {
      await provider.getTransaction({ hash });
      return { known: hash, allNotFound: false };
    } catch (err) {
      if (!(err instanceof viem.TransactionNotFoundError)) {
        allNotFound = false;
        debug(`could not check whether ${hash} is known to the node:`, err);
      }
    }
  }
  return { known: null, allNotFound };
}
