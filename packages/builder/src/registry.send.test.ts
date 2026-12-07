import * as viem from 'viem';
import { makeHarness, TARGET } from './broadcast.test.harness';
import { OnChainRegistry } from './registry';

const policy = { retries: 3, minTimeout: 1, factor: 1 };

describe('OnChainRegistry writes through the send entry', () => {
  const write = (registry: OnChainRegistry) =>
    registry.setPackageOwnership({
      ...registry.contract,
      functionName: 'setPackageOwnership',
      value: 0n,
      args: [viem.stringToHex('dummy-package', { size: 32 }), TARGET],
    } as any);

  const make = (h: ReturnType<typeof makeHarness>, extra: object = {}) =>
    new OnChainRegistry({ address: TARGET, signer: h.signer, provider: h.provider, broadcastPolicy: policy, ...extra });

  it('sends a registry write with maxFeePerGas from the overrides', async () => {
    const h = makeHarness();
    h.setPriorityFee('0x2');
    const hash = await write(make(h, { overrides: { maxFeePerGas: 7n } }));
    const tx = h.signedTxns()[0] as any;
    expect(tx.maxFeePerGas).toBe(7n);
    expect(tx.maxPriorityFeePerGas).toBe(2n);
    expect(hash).toBe(viem.keccak256(h.rawSends[0]));
  });

  it('sends a registry write with maxPriorityFeePerGas from the overrides', async () => {
    const h = makeHarness();
    h.setPriorityFee('0x2');
    await write(make(h, { overrides: { maxFeePerGas: 7n, maxPriorityFeePerGas: 3n } }));
    const tx = h.signedTxns()[0] as any;
    expect(tx.maxFeePerGas).toBe(7n);
    expect(tx.maxPriorityFeePerGas).toBe(3n);
  });

  it('reports a retry of a registry write through onRetry', async () => {
    const h = makeHarness();
    const onRetry = jest.fn();
    h.sendErrors.push(new Error('rpc glitch'));
    await write(make(h, { onRetry, broadcastPolicy: { retries: 1, minTimeout: 1, factor: 1 } }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith(1, 2, expect.any(Error));
  });

  it('retries a registry write without onRetry', async () => {
    const h = makeHarness();
    h.sendErrors.push(new Error('rpc glitch'));
    const hash = await write(make(h));
    expect(hash).toBe(viem.keccak256(h.rawSends[h.rawSends.length - 1]));
    expect(h.rawSends).toHaveLength(2);
  });
});
