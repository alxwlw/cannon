import * as viem from 'viem';
import { makeHarness, runtimeFor, TARGET } from '../broadcast.test.harness';
import { Events } from '../runtime';
import { ABI, deployAddress, deployTxn, storeRead, storeWrite } from './onchain-store';

const k = viem.keccak256(viem.toHex('pkg@main'));
const v = '1700000000_ipfs://Qm';
const setData = viem.encodeFunctionData({ abi: ABI, functionName: 'set', args: [k, viem.toHex(v)] });

describe('utils/onchain-store.ts', () => {
  describe('storeWrite()', () => {
    it('deploys the store and writes through the runtime entry', async () => {
      const h = makeHarness();
      const runtime = runtimeFor(h, false, { gasFee: 7n, priorityGasFee: 3n });

      await storeWrite(runtime, h.signer, k, v);

      const txns = h.signedTxns();
      expect(txns).toHaveLength(2);
      expect(txns[0].to!.toLowerCase()).toEqual(deployTxn.to.toLowerCase());
      expect(txns[0].data).toEqual(deployTxn.data);
      expect(txns[1].to!.toLowerCase()).toEqual(deployAddress.toLowerCase());
      expect(txns[1].data).toEqual(setData);
      for (const tx of txns) {
        expect(tx.maxFeePerGas).toEqual(7n);
        expect(tx.maxPriorityFeePerGas).toEqual(3n);
      }
    });

    it('writes once when the store is deployed', async () => {
      const h = makeHarness();
      h.code.set(deployAddress, '0x60');

      await storeWrite(runtimeFor(h), h.signer, k, v);

      const txns = h.signedTxns();
      expect(txns).toHaveLength(1);
      expect(txns[0].to!.toLowerCase()).toEqual(deployAddress.toLowerCase());
      expect(txns[0].data).toEqual(setData);
    });

    it('reports a retry of the write as BroadcastRetry', async () => {
      const h = makeHarness();
      h.code.set(deployAddress, '0x60');
      const runtime = runtimeFor(h);
      const listener = jest.fn();
      runtime.on(Events.BroadcastRetry, listener);
      h.sendErrors.push(new Error('rpc glitch'));

      const receipt = await storeWrite(runtime, h.signer, k, v);

      expect(listener).toHaveBeenCalledWith(1, 4, expect.any(Error), 0);
      expect(receipt.status).toEqual('success');
    });
  });

  describe('storeRead()', () => {
    it('reads the value written for an address', async () => {
      const h = makeHarness();
      h.callResults.push(viem.encodeAbiParameters([{ type: 'bytes' }], [viem.toHex(v)]));

      expect(await storeRead(h.provider, TARGET, k)).toEqual(v);

      expect(h.callRequests).toHaveLength(1);
      expect((h.callRequests[0].to as string).toLowerCase()).toEqual(deployAddress.toLowerCase());
      expect(h.callRequests[0].data).toEqual(
        viem.encodeFunctionData({ abi: ABI, functionName: 'getWithAddress', args: [TARGET, k] })
      );
    });
  });
});
