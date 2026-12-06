import * as viem from 'viem';
import type { ChainBuilderRuntime } from './runtime';
import { CHAIN, makeHarness, PRIVATE_KEY, rawNonces, runtimeFor, TARGET, unmanaged } from './broadcast.test.harness';
import { createPrivateKeySigner } from './signers';

describe('runtime signers on the pipeline', () => {
  const request = { to: TARGET, data: '0x' as viem.Hex, value: BigInt(0) };
  const send = async (r: ChainBuilderRuntime) => r.sendTransaction(await r.getSigner(TARGET), request);

  it('takes consecutive nonces for an unmanaged account of a live runtime', async () => {
    const h = makeHarness({ signer: unmanaged });
    const r = runtimeFor(h);
    await send(r);
    await send(r);
    expect(rawNonces(h)).toEqual([5, 6]);
  });

  it('manages the default signer of a live runtime too', async () => {
    const h = makeHarness({ signer: unmanaged });
    const r = runtimeFor(h);
    await r.sendTransaction(await r.getDefaultSigner({}), request);
    await r.sendTransaction(await r.getDefaultSigner({}), request);
    expect(rawNonces(h)).toEqual([5, 6]);
  });

  it("keeps the runtime's nonce floor across a provider replaced after a step", async () => {
    const h = makeHarness({ signer: unmanaged });
    const r = runtimeFor(h);
    await send(r);
    r.updateProviderArtifacts({});
    await send(r);
    expect(rawNonces(h)).toEqual([5, 6]);
  });

  it('hands the nonce of an exhausted send back for an unmanaged account of a live runtime', async () => {
    const h = makeHarness({ signer: unmanaged });
    const r = runtimeFor(h);
    h.sendErrors.push(new Error('first'), new Error('second'), new Error('third'), new Error('fourth'));
    await expect(send(r)).rejects.toThrow('fourth');
    await send(r);
    await send(r);
    expect(rawNonces(h)).toEqual([5, 5, 5, 5, 5, 6]);
  });

  it("starts a second runtime from the node's own count", async () => {
    const h = makeHarness({ signer: unmanaged });
    const r = runtimeFor(h);
    await send(r);
    await send(r);
    const h2 = makeHarness({ signer: unmanaged });
    await send(runtimeFor(h2));
    expect(rawNonces(h)).toEqual([5, 6]);
    expect(rawNonces(h2)).toEqual([5]);
  });

  it("leaves an unmanaged account on the node's count when the runtime takes snapshots", async () => {
    const h = makeHarness({ signer: unmanaged });
    const r = runtimeFor(h, true);
    await send(r);
    h.setPendingNonce('0x3');
    await send(r);
    expect(rawNonces(h)).toEqual([5, 3]);
  });

  it("leaves a private-key signer on the node's count when the runtime takes snapshots", async () => {
    const h = makeHarness({ signer: (transport) => createPrivateKeySigner(PRIVATE_KEY, { chain: CHAIN, transport }) });
    const r = runtimeFor(h, true);
    await send(r);
    // the node counts the first send, then is reverted below the floor a manager would have kept
    h.setPendingNonce('0x6');
    await send(r);
    h.setPendingNonce('0x3');
    await send(r);
    expect(rawNonces(h)).toEqual([5, 6, 3]);
  });
});
