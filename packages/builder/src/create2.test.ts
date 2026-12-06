import { runtimeFor, makeHarness } from './broadcast.test.harness';
import { ARACHNID_DEFAULT_DEPLOY_ADDR, ensureArachnidCreate2Exists, makeArachnidCreate2Txn } from './create2';
import { Events } from './runtime';
import { fakeRuntime } from './steps/utils.test.helper';

const DEFAULT_ARACHNID_ADDRESS = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

describe('util.ts', () => {
  describe('ensureArachnidCreate2Exists()', () => {
    it('fails if deploy signer is not defined', async () => {
      jest.mocked(fakeRuntime.provider.getCode).mockResolvedValue('0x');
      (fakeRuntime.getSigner as any) = async () => {
        throw new Error('no signer');
      };

      await expect(() => ensureArachnidCreate2Exists(fakeRuntime, ARACHNID_DEFAULT_DEPLOY_ADDR)).rejects.toThrowError(
        'could not populate arachnid signer address'
      );
    });

    it('deploys the proxy through the runtime entry with the runtime gas settings', async () => {
      const h = makeHarness();
      const runtime = runtimeFor(h, false, { gasFee: 7n, priorityGasFee: 3n });

      const addr = await ensureArachnidCreate2Exists(runtime, ARACHNID_DEFAULT_DEPLOY_ADDR);

      expect(addr.toLowerCase()).toEqual(DEFAULT_ARACHNID_ADDRESS.toLowerCase());
      const txns = h.signedTxns();
      expect(txns).toHaveLength(1);
      expect(txns[0].to).toBeUndefined();
      expect(txns[0].maxFeePerGas).toEqual(7n);
      expect(txns[0].maxPriorityFeePerGas).toEqual(3n);
    });

    it('reports a retry of the proxy deployment as BroadcastRetry', async () => {
      const h = makeHarness();
      const runtime = runtimeFor(h, false, { gasFee: 7n, priorityGasFee: 3n });
      const listener = jest.fn();
      runtime.on(Events.BroadcastRetry, listener);
      h.sendErrors.push(new Error('rpc glitch'));

      await ensureArachnidCreate2Exists(runtime, ARACHNID_DEFAULT_DEPLOY_ADDR);

      expect(listener).toHaveBeenCalledWith(1, 4, expect.any(Error), 0);
    });

    it('sends nothing when the proxy exists', async () => {
      const h = makeHarness();
      h.code.set(DEFAULT_ARACHNID_ADDRESS, '0x1234');

      const addr = await ensureArachnidCreate2Exists(runtimeFor(h), ARACHNID_DEFAULT_DEPLOY_ADDR);

      expect(addr.toLowerCase()).toEqual(DEFAULT_ARACHNID_ADDRESS.toLowerCase());
      expect(h.rawSends).toEqual([]);
    });

    it('forwards a retry from a clone runtime with depth 1', async () => {
      const h = makeHarness();
      const runtime = runtimeFor(h);
      const listener = jest.fn();
      runtime.on(Events.BroadcastRetry, listener);
      h.sendErrors.push(new Error('rpc glitch'));

      await ensureArachnidCreate2Exists(runtime.derive({}), ARACHNID_DEFAULT_DEPLOY_ADDR);

      expect(listener).toHaveBeenCalledWith(1, 4, expect.any(Error), 1);
    });
  });

  describe('makeArachnidCreate2Txn()', () => {
    it('returns the correct address', async () => {
      const [, addr] = makeArachnidCreate2Txn(
        '0x0000000000000000000000000000000000000000000000000000000000000000',
        '0x00',
        '0x0000000000000000000000000000000000000000'
      );

      expect(addr).toEqual('0x4D1A2e2bB4F88F0250f26Ffff098B0b30B26BF38');
    });

    it('returns the correct txn', async () => {
      const [txn] = makeArachnidCreate2Txn(
        '0x0987654321000000000000000000000000000000000000000000000000000000',
        '0x1234567890',
        DEFAULT_ARACHNID_ADDRESS
      );

      expect(txn.to).toEqual(DEFAULT_ARACHNID_ADDRESS);
      expect(txn.data).toEqual('0x09876543210000000000000000000000000000000000000000000000000000001234567890');
    });

    it('works with arbitrary string salt', async () => {
      const [, addr] = makeArachnidCreate2Txn(
        'hello world', // arbitrary string salt
        '0x00',
        '0x0000000000000000000000000000000000000000'
      );

      expect(addr).toEqual('0x69D36DFe281136ef662ED1A2E80a498A5461226D');
    });
  });
});
