import { BLOCK_TIMESTAMP, runtimeFor, makeHarness } from './broadcast.test.harness';
import * as viem from 'viem';
import {
  ARACHNID_DEFAULT_DEPLOY_ADDR,
  deployViaArachnid,
  ensureArachnidCreate2Exists,
  makeArachnidCreate2Txn,
} from './create2';
import { CannonError } from './error';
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

describe('deployViaArachnid()', () => {
  const SALT = 'deploy-via-arachnid';
  const INITCODE = '0x6080' as viem.Hex;
  const [, EXPECTED] = makeArachnidCreate2Txn(SALT, INITCODE, DEFAULT_ARACHNID_ADDRESS);

  const setup = () => {
    const h = makeHarness();
    h.code.set(DEFAULT_ARACHNID_ADDRESS, '0x01');
    const getDefaultSigner = jest.fn(async () => h.signer);
    const runtime = runtimeFor(h, false, { getDefaultSigner });
    const signer = { seed: { txn: {} } };
    return { h, runtime, getDefaultSigner, signer };
  };

  it('deploys through the proxy and returns the create2 address', async () => {
    const { h, runtime, signer } = setup();

    const { address, confirmed } = await deployViaArachnid(runtime, {
      create2: true,
      salt: SALT,
      initcode: INITCODE,
      signer,
      ifExists: 'fail',
    });

    expect(address).toEqual(EXPECTED);
    const txns = h.signedTxns();
    expect(txns).toHaveLength(1);
    expect(txns[0].to?.toLowerCase()).toEqual(DEFAULT_ARACHNID_ADDRESS.toLowerCase());
    expect(txns[0].data).toEqual(viem.concatHex([viem.keccak256(viem.toBytes(SALT)), INITCODE]));
    expect(confirmed!.receipt.status).toEqual('success');
    expect(confirmed!.block.timestamp).toEqual(BigInt(BLOCK_TIMESTAMP));
  });

  it('deploys a missing proxy before the create2 send', async () => {
    const { h, runtime, signer } = setup();
    h.code.delete(DEFAULT_ARACHNID_ADDRESS);

    const { address } = await deployViaArachnid(runtime, {
      create2: true,
      salt: SALT,
      initcode: INITCODE,
      signer,
      ifExists: 'fail',
    });

    expect(address).toEqual(EXPECTED);
    const txns = h.signedTxns();
    expect(txns).toHaveLength(2);
    expect(txns[0].to).toBeUndefined();
    expect(txns[1].to?.toLowerCase()).toEqual(DEFAULT_ARACHNID_ADDRESS.toLowerCase());
  });

  it('uses the proxy of a custom deployer', async () => {
    const { h, runtime, signer } = setup();
    const deployer = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const proxy = viem.getCreateAddress({ from: deployer, nonce: 0n });
    h.code.set(proxy, '0x01');

    const { address } = await deployViaArachnid(runtime, {
      create2: deployer,
      salt: SALT,
      initcode: INITCODE,
      signer,
      ifExists: 'fail',
    });

    expect(address).toEqual(makeArachnidCreate2Txn(SALT, INITCODE, proxy)[1]);
    expect(h.signedTxns().map((t) => t.to?.toLowerCase())).toEqual([proxy.toLowerCase()]);
  });

  it('passes the gas limit of the step', async () => {
    const { h, runtime, signer } = setup();

    await deployViaArachnid(runtime, {
      create2: true,
      salt: SALT,
      initcode: INITCODE,
      signer,
      gasLimit: '500000',
      ifExists: 'fail',
    });

    expect(h.signedTxns()[0].gas).toEqual(500000n);
  });

  it('refuses code at the address when ifExists is fail', async () => {
    const { h, runtime, getDefaultSigner, signer } = setup();
    h.code.set(EXPECTED, '0x6080');

    const err = await deployViaArachnid(runtime, {
      create2: true,
      salt: SALT,
      initcode: INITCODE,
      signer,
      ifExists: 'fail',
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CannonError);
    expect(err.code).toEqual('CREATE2_COLLISION');
    expect(err.message).toBe(
      `The contract at the create2 destination ${EXPECTED} is already deployed, but the Cannon state does not recognize that this contract has already been deployed. This typically indicates incorrect upgrade configuration. Please confirm if this contract should already be deployed or not, and if you want to continue the build as-is, add 'ifExists = "continue"' to the step definition`
    );
    expect(h.rawSends).toEqual([]);
    expect(getDefaultSigner).not.toHaveBeenCalled();
  });

  it('keeps code at the address when ifExists is continue', async () => {
    const { h, runtime, getDefaultSigner, signer } = setup();
    h.code.set(EXPECTED, '0x6080');

    const res = await deployViaArachnid(runtime, {
      create2: true,
      salt: SALT,
      initcode: INITCODE,
      signer,
      ifExists: 'continue',
    });

    expect(res).toEqual({ address: EXPECTED, confirmed: null });
    expect(h.rawSends).toEqual([]);
    expect(getDefaultSigner).not.toHaveBeenCalled();
  });

  it('refuses a reverted deployment', async () => {
    const { h, runtime, signer } = setup();
    h.receiptFields.push({ status: 'reverted' });

    const err = await deployViaArachnid(runtime, {
      create2: true,
      salt: SALT,
      initcode: INITCODE,
      signer,
      ifExists: 'fail',
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CannonError);
    expect(err.code).toEqual('TRANSACTION_REVERTED');
  });
});
