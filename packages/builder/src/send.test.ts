import * as viem from 'viem';
import { BLOCK_TIMESTAMP, makeHarness, runtimeFor, TARGET } from './broadcast.test.harness';
import { CannonError } from './error';
import { Events } from './runtime';
import { chooseSigner, GasSettings, sendConfirmed, sendTransaction } from './send';

const policy = { retries: 3, minTimeout: 1, factor: 1 };
const request = { to: TARGET, data: '0x' as const };

describe('send.ts sendTransaction()', () => {
  const sendWith = async (gas?: GasSettings, h = makeHarness()) => {
    await sendTransaction({ signer: h.signer, provider: h.provider, policy, gas }, request);
    return h.signedTxns()[0] as any;
  };

  it('applies gasFee and priorityGasFee as EIP-1559 fees', async () => {
    const tx = await sendWith({ gasFee: 7n, priorityGasFee: 3n });
    expect(tx.maxFeePerGas).toBe(7n);
    expect(tx.maxPriorityFeePerGas).toBe(3n);
  });

  it('applies a legacy gasPrice', async () => {
    const tx = await sendWith({ gasPrice: 9n });
    expect(tx.gasPrice).toBe(9n);
    expect(tx.maxFeePerGas).toBeUndefined();
  });

  it('prefers EIP-1559 settings over gasPrice', async () => {
    const tx = await sendWith({ gasFee: 7n, gasPrice: 9n });
    expect(tx.maxFeePerGas).toBe(7n);
    expect(tx.gasPrice).toBeUndefined();
  });

  it('passes priorityGasFee alone through', async () => {
    const tx = await sendWith({ priorityGasFee: 3n });
    expect(tx.maxPriorityFeePerGas).toBe(3n);
  });

  it('leaves fees to the node without settings', async () => {
    const h = makeHarness();
    h.setPriorityFee('0x2');
    const tx = await sendWith(undefined, h);
    expect(tx.maxPriorityFeePerGas).toBe(2n);
  });

  it('hands the settings to a json-rpc signer', async () => {
    const h = makeHarness({ jsonRpcAccount: true });
    await sendTransaction(
      { signer: h.signer, provider: h.provider, policy, gas: { gasFee: 7n, priorityGasFee: 3n } },
      request
    );
    expect(h.walletSends[0].maxFeePerGas).toBe('0x7');
    expect(h.walletSends[0].maxPriorityFeePerGas).toBe('0x3');
  });

  it('reports a retry through onRetry', async () => {
    const h = makeHarness();
    h.sendErrors.push(new Error('rpc glitch'));
    const onRetry = jest.fn();
    const oneRetry = { retries: 1, minTimeout: 1, factor: 1 };
    const receipt = await sendTransaction({ signer: h.signer, provider: h.provider, policy: oneRetry, onRetry }, request);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith(1, 2, expect.any(Error));
    expect(receipt.status).toBe('success');
  });
});

describe('ChainBuilderRuntime.sendTransaction', () => {
  it('hands the runtime gas settings to the entry', async () => {
    const h = makeHarness();
    const runtime = runtimeFor(h, false, { gasFee: 7n, priorityGasFee: 3n });
    await runtime.sendTransaction(h.signer, { to: TARGET });
    const tx = h.signedTxns()[0] as any;
    expect(tx.maxFeePerGas).toBe(7n);
    expect(tx.maxPriorityFeePerGas).toBe(3n);
  });

  it('hands the runtime gasPrice to the entry', async () => {
    const h = makeHarness();
    const runtime = runtimeFor(h, false, { gasPrice: 9n });
    await runtime.sendTransaction(h.signer, { to: TARGET });
    const tx = h.signedTxns()[0] as any;
    expect(tx.gasPrice).toBe(9n);
    expect(tx.maxFeePerGas).toBeUndefined();
  });

  it('emits BroadcastRetry with depth 0 on a retry', async () => {
    const h = makeHarness();
    const runtime = runtimeFor(h, false, { broadcastPolicy: { retries: 1, minTimeout: 1, factor: 1 } });
    h.sendErrors.push(new Error('rpc glitch'));
    const listener = jest.fn();
    runtime.on(Events.BroadcastRetry, listener);
    await runtime.sendTransaction(h.signer, { to: TARGET });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(1, 2, expect.any(Error), 0);
  });
});

const OTHER = '0x0000000000000000000000000000000000000001' as const;

describe('send.ts chooseSigner()', () => {
  const setup = () => {
    const h = makeHarness();
    const getSigner = jest.fn(async () => h.signer);
    const getDefaultSigner = jest.fn(async () => h.signer);
    const runtime = runtimeFor(h, false, { getSigner, getDefaultSigner });
    return { runtime, getSigner, getDefaultSigner };
  };

  it('uses the from address of the step', async () => {
    const { runtime, getSigner, getDefaultSigner } = setup();
    await chooseSigner(runtime, { from: OTHER, seed: { txn: { data: '0x01' }, salt: 's' } });
    expect(getSigner).toHaveBeenCalledWith(OTHER);
    expect(getDefaultSigner).not.toHaveBeenCalled();
  });

  it('seeds the default signer with an empty transaction and no salt without a seed', async () => {
    const { runtime, getDefaultSigner } = setup();
    await chooseSigner(runtime, {});
    expect(getDefaultSigner).toHaveBeenCalledWith({}, undefined);
  });

  it('falls back to the default signer seeded by the transaction and salt', async () => {
    const { runtime, getSigner, getDefaultSigner } = setup();
    await chooseSigner(runtime, { seed: { txn: { data: '0x01' }, salt: 's' } });
    expect(getDefaultSigner).toHaveBeenCalledWith({ data: '0x01' }, 's');
    expect(getSigner).not.toHaveBeenCalled();
  });
});

describe('send.ts sendConfirmed()', () => {
  it('parses the gas limit before it chooses the signer', async () => {
    const h = makeHarness();
    const getDefaultSigner = jest.fn(async () => h.signer);
    const runtime = runtimeFor(h, false, { getDefaultSigner });
    await expect(sendConfirmed(runtime, { seed: { txn: {} } }, { to: TARGET, data: '0x' }, '12k')).rejects.toThrow(
      'overrides.gasLimit must be a non-negative integer string'
    );
    expect(getDefaultSigner).not.toHaveBeenCalled();
  });

  const req = { to: TARGET, data: '0x' as const };

  it('parses the gas limit of the step', async () => {
    const h = makeHarness();
    await sendConfirmed(runtimeFor(h), h.signer, req, '123000');
    expect((h.signedTxns()[0] as any).gas).toBe(123000n);
  });

  it('rejects a malformed gas limit before sending', async () => {
    const h = makeHarness();
    await expect(sendConfirmed(runtimeFor(h), h.signer, req, '12k')).rejects.toThrow(
      'overrides.gasLimit must be a non-negative integer string'
    );
    expect(h.rawSends).toHaveLength(0);
  });

  it('keeps the gas settings and retry of the runtime', async () => {
    const h = makeHarness();
    const runtime = runtimeFor(h, false, { gasFee: 7n, priorityGasFee: 3n });
    const listener = jest.fn();
    runtime.on(Events.BroadcastRetry, listener);
    h.sendErrors.push(new Error('rpc glitch'));
    await sendConfirmed(runtime, h.signer, req);
    const tx = h.signedTxns()[0] as any;
    expect(tx.maxFeePerGas).toBe(7n);
    expect(tx.maxPriorityFeePerGas).toBe(3n);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('returns the receipt with its block', async () => {
    const h = makeHarness();
    const { receipt, block } = await sendConfirmed(runtimeFor(h), h.signer, req);
    expect(receipt.transactionHash).toBe(viem.keccak256(h.rawSends[0]));
    expect(block.timestamp).toBe(BigInt(BLOCK_TIMESTAMP));
    expect(block.hash).toBe(receipt.blockHash);
  });

  it('retries the block read', async () => {
    const h = makeHarness();
    h.blockErrors.push(new Error('header not found'));
    const { block } = await sendConfirmed(runtimeFor(h), h.signer, req);
    expect(block.timestamp).toBe(BigInt(BLOCK_TIMESTAMP));
    expect(h.calls.eth_getBlockByHash).toBe(2);
  });

  it('refuses a reverted receipt', async () => {
    const h = makeHarness();
    h.receiptFields.push({ status: 'reverted' });
    const err = await sendConfirmed(runtimeFor(h), h.signer, req).catch((e) => e);
    expect(err).toBeInstanceOf(CannonError);
    expect(err.code).toBe('TRANSACTION_REVERTED');
    expect(err.message).toContain(viem.keccak256(h.rawSends[0]));
    expect(h.calls.eth_getBlockByHash).toBeUndefined();
  });

  it('resolves a signer choice only when it sends', async () => {
    const h = makeHarness();
    const getSigner = jest.fn(async () => h.signer);
    const getDefaultSigner = jest.fn(async () => h.signer);
    const runtime = runtimeFor(h, false, { getSigner, getDefaultSigner });
    await sendConfirmed(runtime, { seed: { txn: {} } }, req);
    expect(getDefaultSigner).toHaveBeenCalledTimes(1);
    await sendConfirmed(runtime, h.signer, req);
    expect(getDefaultSigner).toHaveBeenCalledTimes(1);
    expect(getSigner).not.toHaveBeenCalled();
  });
});
