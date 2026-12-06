/**
 * Builds the signers of Cannon. A caller names a key or an address and the connection; this module puts together
 * the wallet client and, for a private key, the nonce manager.
 *
 * A signer from a private key carries its own nonce manager, one per signer, so that a direct viem
 * `wallet.sendTransaction` and the broadcast pipeline take their nonces from the same counter. The manager reads
 * the pending count through the client that asks it: the provider in the pipeline (`takeNonce` in `broadcast.ts`),
 * the wallet client in a direct viem send.
 *
 * A json-rpc signer has no manager: the node or the wallet that holds the key assigns the nonce.
 *
 * `ChainBuilderRuntime` owns one more manager, a fallback (`createNonceManager` in `runtime.ts`), and hands every
 * signer through this module: on a live chain `withNonceManager` lends the fallback to a local account that has
 * none; on a runtime that takes snapshots `withoutNonceManager` takes the manager away, so that the pending count
 * of the node, which is reverted between layers, is the only truth.
 */
import * as viem from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createNonceManager, jsonRpc } from 'viem/nonce';
import type { CannonSigner } from './types';

/** Where a signer sends: the chain and the transport of its wallet client. */
export type SignerConnection = { chain?: viem.Chain; transport: viem.Transport };

export function createPrivateKeySigner(privateKey: viem.Hex, via: SignerConnection): CannonSigner {
  const account = privateKeyToAccount(privateKey, { nonceManager: createNonceManager({ source: jsonRpc() }) });
  const wallet = viem.createWalletClient({ account, chain: via.chain, transport: via.transport });
  return { wallet, address: account.address };
}

export function createJsonRpcSigner(address: viem.Address, via: SignerConnection): CannonSigner {
  const wallet = viem.createWalletClient({ account: address, chain: via.chain, transport: via.transport });
  return { wallet, address };
}

export async function impersonateSigner(client: viem.TestClient, address: viem.Address): Promise<CannonSigner> {
  await client.impersonateAccount({ address });
  await client.setBalance({ address, value: viem.parseEther('10000') });
  return createJsonRpcSigner(address, { chain: client.chain, transport: viem.custom(client.transport) });
}

/**
 * Gives a local account that has no nonce manager the given one, in a new signer; the account of the original is
 * not changed (one object may be handed to many runtimes). A json-rpc account, or an account that has its own
 * manager, comes back as the same signer.
 */
export function withNonceManager(signer: CannonSigner, manager: viem.NonceManager): CannonSigner {
  const account = signer.wallet.account;
  if (!account || account.type !== 'local' || account.nonceManager) return signer;
  const managed = { ...account, nonceManager: manager };
  const wallet = viem.createWalletClient({
    account: managed,
    chain: signer.wallet.chain,
    transport: viem.custom(signer.wallet.transport),
  });
  return { wallet, address: signer.address };
}

/**
 * The mirror of `withNonceManager`: a local account that has a nonce manager comes back in a new signer whose
 * account has none, so that every send reads the pending count of the node. The original signer and its account are
 * not changed. A json-rpc account, no account, or a local account without a manager comes back as the same signer.
 */
export function withoutNonceManager(signer: CannonSigner): CannonSigner {
  const account = signer.wallet.account;
  if (!account || account.type !== 'local' || !account.nonceManager) return signer;
  const unmanaged = { ...account };
  delete unmanaged.nonceManager;
  const wallet = viem.createWalletClient({
    account: unmanaged,
    chain: signer.wallet.chain,
    transport: viem.custom(signer.wallet.transport),
  });
  return { wallet, address: signer.address };
}
