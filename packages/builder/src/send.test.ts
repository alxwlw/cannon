import { makeHarness, runtimeFor, TARGET } from './broadcast.test.harness';
import { Events } from './runtime';
import { GasSettings, sendTransaction } from './send';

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
