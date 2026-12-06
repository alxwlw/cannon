// Scripted-node harness shared by the broadcast tests: a fake node behind a custom transport, the signers and the
// runtime that send through it. Not a test file (jest picks up only `*.test.ts`).
import * as viem from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import { createNonceManager, jsonRpc } from 'viem/nonce';
import { InMemoryRegistry } from './registry';
import { ChainBuilderRuntime } from './runtime';
import type { CannonSigner, ChainBuilderRuntimeInfo } from './types';

export const CHAIN: viem.Chain = { ...mainnet, id: 6343 };
export const PRIVATE_KEY = '0x1111111111111111111111111111111111111111111111111111111111111111';
export const TX_HASH = `0x${'ab'.repeat(32)}` as viem.Hash;
export const TARGET = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as viem.Address;
export const REAL_BLOCK_HASH = `0x${'cd'.repeat(32)}` as viem.Hash;
// what MegaETH reports on the receipt of a preconfirmed transaction whose block is not sealed yet
export const PLACEHOLDER_BLOCK_HASH = `0x${'f'.repeat(64)}` as viem.Hash;
// queue sentinel: the fake node answers eth_getTransactionReceipt with null for that read
export const MISSING_RECEIPT = `0x${'ee'.repeat(32)}` as viem.Hash;

// The RPC keeps answering a stale pending nonce (5) no matter what was already sent. This is the
// strict-ordering / lagging-replica behaviour from issue #1875 that the pipeline has to survive.
export const STALE_NONCE = '0x5';

export type Harness = {
  signer: CannonSigner;
  provider: viem.PublicClient;
  calls: Record<string, number>;
  sendErrors: Error[];
  lookupErrors: Error[];
  prepareErrors: Error[];
  consume: jest.Mock;
  signedNonces: () => number[];
  signedTxns: () => viem.TransactionSerializableGeneric[];
  receipts: viem.Hash[];
  // block hashes the fake node reports for the sent transaction, one per receipt read: the first is
  // handed out by waitForTransactionReceipt, the rest by eth_getTransactionReceipt. The last entry is
  // repeated once the queue runs dry. Empty means a sealed receipt with REAL_BLOCK_HASH right away.
  blockHashes: viem.Hash[];
  rawSends: viem.Hex[];
  // the request objects json-rpc signers hand to eth_sendTransaction, as the node receives them
  walletSends: Record<string, unknown>[];
  known: Set<viem.Hash>;
  // bytecode eth_getCode answers per address (compared without case); '0x' for an address not listed
  code: Map<viem.Address, viem.Hex>;
  // results eth_call answers with, one per call; '0x' once the queue is empty
  callResults: viem.Hex[];
  // the request objects eth_call received, as the node gets them
  callRequests: Record<string, unknown>[];
  setPriorityFee: (hex: viem.Hex) => void;
  // the pending transaction count the fake node answers eth_getTransactionCount with (STALE_NONCE by default)
  setPendingNonce: (hex: viem.Hex) => void;
};

export function makeHarness(
  opts: {
    jsonRpcAccount?: boolean;
    // fields merged into every prepareTransactionRequest result. A viem that fills the request through
    // eth_fillTransaction (2.51.3 does) copies the node's gasPrice next to maxFeePerGas /
    // maxPriorityFeePerGas; the viem this package tests against (2.30.1) has no such path, so the shape
    // is injected here.
    preparedExtra?: Record<string, unknown>;
    // replaces the signer of the harness; its own account (`consume`, `signedNonces`) then takes no part
    signer?: (transport: viem.Transport) => CannonSigner;
  } = {}
): Harness {
  const calls: Record<string, number> = {};
  const sendErrors: Error[] = [];
  const lookupErrors: Error[] = [];
  const prepareErrors: Error[] = [];
  const receipts: viem.Hash[] = [];
  const blockHashes: viem.Hash[] = [];
  const rawSends: viem.Hex[] = [];
  const walletSends: Record<string, unknown>[] = [];
  const known = new Set<viem.Hash>();
  const code = new Map<viem.Address, viem.Hex>();
  const callResults: viem.Hex[] = [];
  const callRequests: Record<string, unknown>[] = [];
  let priorityFee: viem.Hex = '0x1';
  let pendingNonce: viem.Hex = STALE_NONCE;

  const nextBlockHash = (): viem.Hash => {
    if (blockHashes.length === 0) return REAL_BLOCK_HASH;
    return blockHashes.length > 1 ? blockHashes.shift()! : blockHashes[0];
  };
  const fakeReceipt = (hash: viem.Hash, blockHash: viem.Hash) =>
    ({ transactionHash: hash, blockHash, status: 'success' } as viem.TransactionReceipt);

  // retryCount: 0 — viem's transport-level retry would otherwise swallow the injected failures
  const transport = viem.custom(
    {
      async request({ method, params }: { method: string; params?: unknown[] }) {
        calls[method] = (calls[method] ?? 0) + 1;
        switch (method) {
          case 'eth_chainId':
            return viem.numberToHex(CHAIN.id);
          case 'eth_getTransactionCount':
            return pendingNonce;
          case 'eth_getCode': {
            const [address] = params as [viem.Address];
            for (const [at, bytecode] of code) if (at.toLowerCase() === address.toLowerCase()) return bytecode;
            return '0x';
          }
          case 'eth_call':
            callRequests.push((params as [Record<string, unknown>])[0]);
            return callResults.shift() ?? '0x';
          case 'eth_getBalance':
            return '0xde0b6b3a7640000';
          case 'eth_gasPrice':
            return '0x1';
          case 'eth_estimateGas':
            return '0x5208';
          case 'eth_getBlockByNumber':
            return {
              baseFeePerGas: '0x1',
              number: '0x1',
              gasLimit: '0x1',
              gasUsed: '0x0',
              timestamp: '0x0',
              transactions: [],
            };
          case 'eth_maxPriorityFeePerGas':
            return priorityFee;
          case 'eth_sendRawTransaction': {
            const [raw] = params as [viem.Hex];
            rawSends.push(raw);
            const err = sendErrors.shift();
            if (err) {
              // 'socket hang up' models a node that accepted the transaction but whose reply was lost
              if (err.message === 'socket hang up') known.add(viem.keccak256(raw));
              throw err;
            }
            return viem.keccak256(raw);
          }
          case 'eth_sendTransaction': {
            walletSends.push((params as [Record<string, unknown>])[0]);
            const err = sendErrors.shift();
            if (err) throw err;
            return TX_HASH;
          }
          case 'eth_getTransactionReceipt': {
            const [hash] = params as [viem.Hash];
            const blockHash = nextBlockHash();
            if (blockHash === MISSING_RECEIPT) return null;
            return {
              transactionHash: hash,
              blockHash,
              blockNumber: '0x1',
              transactionIndex: '0x0',
              from: TARGET,
              to: TARGET,
              cumulativeGasUsed: '0x5208',
              gasUsed: '0x5208',
              effectiveGasPrice: '0x1',
              contractAddress: null,
              logs: [],
              logsBloom: `0x${'0'.repeat(512)}`,
              status: '0x1',
              type: '0x2',
            };
          }
          case 'eth_getTransactionByHash': {
            const [hash] = params as [viem.Hash];
            const lookupErr = lookupErrors.shift();
            if (lookupErr) throw lookupErr;
            if (!known.has(hash)) return null;
            return {
              hash,
              nonce: STALE_NONCE,
              from: TARGET,
              to: TARGET,
              value: '0x0',
              gas: '0x5208',
              input: '0x',
              blockHash: null,
              blockNumber: null,
              transactionIndex: null,
              type: '0x2',
              chainId: viem.numberToHex(CHAIN.id),
              maxFeePerGas: '0x1',
              maxPriorityFeePerGas: '0x1',
              v: '0x0',
              r: '0x0',
              s: '0x0',
            };
          }
          default:
            throw new Error(`unexpected rpc method ${method}`);
        }
      },
    },
    { retryCount: 0 }
  );

  const manager = createNonceManager({ source: jsonRpc() });
  const consume = jest.fn((args: Parameters<viem.NonceManager['consume']>[0]) => manager.consume(args));
  const account = privateKeyToAccount(PRIVATE_KEY, { nonceManager: { ...manager, consume } });
  const signTransaction = jest.spyOn(account, 'signTransaction');

  const wallet = viem.createWalletClient({ account: opts.jsonRpcAccount ? TARGET : account, chain: CHAIN, transport });

  const provider = viem.createPublicClient({ chain: CHAIN, transport }).extend((client) => ({
    waitForTransactionReceipt: async ({ hash }: { hash: viem.Hash }) => {
      receipts.push(hash);
      return fakeReceipt(hash, nextBlockHash());
    },
    // shifts an injected failure before delegating to the real prepare, so tests still exercise viem's
    // actual prepareTransactionRequest path (fee/gas estimation) rather than a stubbed-out replacement
    prepareTransactionRequest: (async (args: Parameters<typeof client.prepareTransactionRequest>[0]) => {
      const err = prepareErrors.shift();
      if (err) throw err;
      return { ...(await client.prepareTransactionRequest(args)), ...opts.preparedExtra };
    }) as typeof client.prepareTransactionRequest,
  }));

  return {
    signer: opts.signer ? opts.signer(transport) : { address: wallet.account.address, wallet },
    provider,
    calls,
    sendErrors,
    lookupErrors,
    prepareErrors,
    consume,
    signedNonces: () => signTransaction.mock.calls.map(([tx]) => Number(tx.nonce)),
    signedTxns: () => signTransaction.mock.calls.map(([tx]) => tx as viem.TransactionSerializableGeneric),
    receipts,
    blockHashes,
    rawSends,
    walletSends,
    known,
    code,
    callResults,
    callRequests,
    setPriorityFee: (hex) => {
      priorityFee = hex;
    },
    setPendingNonce: (hex) => {
      pendingNonce = hex;
    },
  };
}

// the nonce of every raw transaction the node received, failed attempts included
export function rawNonces(h: Harness): number[] {
  return h.rawSends.map((raw) => Number(viem.parseTransaction(raw).nonce));
}

// a local account without a nonce manager of its own, as `hardhat-cannon` builds it
export const unmanaged = (transport: viem.Transport): CannonSigner => {
  const account = privateKeyToAccount(PRIVATE_KEY);
  return { address: account.address, wallet: viem.createWalletClient({ account, chain: CHAIN, transport }) };
};

export function ctx(h: Harness) {
  return { signer: h.signer, provider: h.provider, policy: { retries: 3, minTimeout: 1, factor: 1 } };
}

export const runtimeFor = (h: Harness, snapshots = false, info: Partial<ChainBuilderRuntimeInfo> = {}) =>
  new ChainBuilderRuntime(
    {
      provider: h.provider,
      chainId: CHAIN.id,
      getSigner: async () => h.signer,
      getDefaultSigner: async () => h.signer,
      snapshots,
      allowPartialDeploy: false,
      broadcastPolicy: { retries: 3, minTimeout: 1, factor: 1 },
      ...info,
    },
    new InMemoryRegistry()
  );
