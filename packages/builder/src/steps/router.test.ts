import * as viem from 'viem';
import { fixtureContractData, fixtureCtx } from '../../test/fixtures';
import { validateConfig } from '../actions';
import { BLOCK_TIMESTAMP, makeHarness } from '../broadcast.test.harness';
import { makeArachnidCreate2Txn } from '../create2';
import { CannonError } from '../error';
import action from './router';
import { PackageReference } from '../package-reference';
import { stepRuntime } from './step.test.harness';

const DEFAULT_ARACHNID_ADDRESS = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

describe('steps/router.ts', () => {
  describe('validate', () => {
    it('fails when not setting values', () => {
      expect(() => validateConfig(action.validate, {})).toThrow('Field: contracts');
    });

    it('fails when setting invalid value', () => {
      expect(() => validateConfig(action.validate, { contracts: [], invalid: ['something'] })).toThrow(
        "Unrecognized key(s) in object: 'invalid'"
      );
    });
  });

  describe('configInject()', () => {
    it('injects all fields', async () => {
      const result = action.configInject(
        fixtureCtx({
          settings: { a: 'A', b: 'B', from: 'FROM', salt: 'SALT' },
        }),
        {
          contracts: ['<%= settings.a %>', '<%= settings.b %>'],
          from: '<%= settings.from %>',
          salt: '<%= settings.salt %>',
        }
      );

      expect(result).toStrictEqual({
        contracts: ['A', 'B'],
        from: 'FROM',
        includeDiamondCompatibility: true,
        salt: 'SALT',
      });
    });
  });

  describe('exec()', () => {
    const SALT = 'is.salty';
    const FROM = '0x1234123412341234123412341234123412341234';
    const DEPLOYED = '0x00000000000000000000000000000000000000d1';
    const contracts = { Greeter: fixtureContractData('Greeter') };
    const step = { ref: new PackageReference('router-test:0.0.0'), currentLabel: 'router.Router' };
    const config = { contracts: Object.keys(contracts) };
    // a runtime on a fresh scripted node with the arachnid proxy deployed
    const setup = () => {
      const h = makeHarness();
      h.code.set(DEFAULT_ARACHNID_ADDRESS, '0x01');
      return { h, ...stepRuntime(h) };
    };
    const run = (runtime: ReturnType<typeof setup>['runtime'], extra: Record<string, unknown> = {}) =>
      action.exec(runtime, fixtureCtx({ contracts }), { ...config, ...extra } as any, step);

    it('throws an error on missing contract file', async () => {
      const { runtime } = setup();

      await expect(action.exec(runtime, fixtureCtx({}), config, step)).rejects.toThrow('contract not found: Greeter');
    });

    it('generates and deploys Router with a single contract', async () => {
      const { h, runtime, getDefaultSigner } = setup();
      h.receiptFields.push({ contractAddress: DEPLOYED });

      const res = await run(runtime, { salt: SALT });

      expect(res.contracts).toMatchObject({
        Router: {
          address: DEPLOYED,
          abi: expect.arrayContaining(contracts.Greeter.abi),
          deployedOn: step.currentLabel,
          deployTxnHash: h.receipts[0],
          deployTxnBlockNumber: '1',
          deployTimestamp: BigInt(BLOCK_TIMESTAMP).toString(),
          contractName: 'Router',
          sourceName: 'Router.sol',
          gasCost: '1',
          gasUsed: 21000,
        },
      });

      // plain deploy: no `to` (contract creation); no gas limit configured, so the gas is the estimate of the node
      const signed = h.signedTxns();
      expect(signed).toHaveLength(1);
      expect(signed[0].to).toBeUndefined();
      expect(signed[0].gas).toBe(0x5208n);
      expect(signed[0].data).toMatch(/^0x[0-9a-f]+$/);
      // the signer is seeded by the exact deploy transaction and the salt
      expect(getDefaultSigner).toHaveBeenCalledTimes(1);
      expect(getDefaultSigner).toHaveBeenCalledWith({ data: signed[0].data }, SALT);
    });

    it('passes the gas limit of the step', async () => {
      const { h, runtime } = setup();
      h.receiptFields.push({ contractAddress: DEPLOYED });

      await run(runtime, { overrides: { gasLimit: '123000' } });

      expect(h.signedTxns()[0].gas).toBe(123000n);
    });

    it('generates and deploys Router with create2', async () => {
      const { h, runtime, getSigner, getDefaultSigner } = setup();

      const res = await run(runtime, { create2: true, salt: SALT });

      const signed = h.signedTxns();
      expect(signed).toHaveLength(1);
      expect(signed[0].to?.toLowerCase()).toEqual(DEFAULT_ARACHNID_ADDRESS.toLowerCase());
      const initcode = viem.sliceHex(signed[0].data!, 32);
      expect(signed[0].data).toEqual(viem.concatHex([viem.keccak256(viem.toBytes(SALT)), initcode]));
      expect(res.contracts).toMatchObject({
        Router: {
          address: makeArachnidCreate2Txn(SALT, initcode, DEFAULT_ARACHNID_ADDRESS)[1],
          abi: expect.arrayContaining(contracts.Greeter.abi),
          deployedOn: step.currentLabel,
          deployTxnHash: h.receipts[0],
          deployTxnBlockNumber: '1',
          deployTimestamp: BigInt(BLOCK_TIMESTAMP).toString(),
          contractName: 'Router',
          sourceName: 'Router.sol',
          gasCost: '1',
          gasUsed: 21000,
        },
      });
      // the signer is seeded by the router deploy transaction (not the create2 one) and the salt
      expect(getDefaultSigner).toHaveBeenCalledTimes(1);
      expect(getDefaultSigner).toHaveBeenCalledWith({ data: initcode }, SALT);
      expect(getSigner).not.toHaveBeenCalled();
    });

    it('continues when create2 contract already exists with ifExists', async () => {
      const { h, runtime, getSigner, getDefaultSigner } = setup();
      // learn the create2 address from a first deployment, then put code there
      const first = await run(runtime, { create2: true, salt: SALT });
      const address = first.contracts!.Router.address as viem.Address;
      h.code.set(address, '0x60806040');
      h.rawSends.length = 0;
      getDefaultSigner.mockClear();

      const res = await run(runtime, { create2: true, salt: SALT, ifExists: 'continue' });

      expect(res.contracts!.Router).toMatchObject({
        address,
        deployTxnHash: '',
        deployTxnBlockNumber: '',
        deployTimestamp: '',
        gasCost: '0',
        gasUsed: 0,
      });
      expect(h.rawSends).toHaveLength(0);
      expect(getDefaultSigner).not.toHaveBeenCalled();
      expect(getSigner).not.toHaveBeenCalled();
    });

    it('throws error when create2 contract exists without ifExists', async () => {
      const { h, runtime, getSigner, getDefaultSigner } = setup();
      const first = await run(runtime, { create2: true, salt: SALT });
      h.code.set(first.contracts!.Router.address as viem.Address, '0x60806040');
      h.rawSends.length = 0;
      getDefaultSigner.mockClear();

      const err = await run(runtime, { create2: true, salt: SALT }).catch((e) => e);

      expect(err).toBeInstanceOf(CannonError);
      expect(err.code).toEqual('CREATE2_COLLISION');
      expect(err.message).toContain('The contract at the create2 destination');
      expect(h.rawSends).toHaveLength(0);
      expect(getDefaultSigner).not.toHaveBeenCalled();
      expect(getSigner).not.toHaveBeenCalled();
    });

    it('uses custom create2 deployer address', async () => {
      const { h, runtime } = setup();
      const deployer = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
      const proxy = viem.getCreateAddress({ from: deployer, nonce: 0n });
      h.code.set(proxy, '0x01');

      await run(runtime, { create2: deployer, salt: SALT, overrides: { gasLimit: '77000' } });

      const signed = h.signedTxns();
      expect(signed).toHaveLength(1);
      expect(signed[0].to?.toLowerCase()).toEqual(proxy.toLowerCase());
      expect(signed[0].gas).toBe(77000n);
    });

    it('signs with the from address of the step', async () => {
      const { h, runtime, getSigner, getDefaultSigner } = setup();
      h.receiptFields.push({ contractAddress: DEPLOYED });

      await run(runtime, { from: FROM });

      expect(getSigner).toHaveBeenCalledTimes(1);
      expect(getSigner).toHaveBeenCalledWith(FROM);
      expect(getDefaultSigner).not.toHaveBeenCalled();
    });

    it('signs the create2 deployment with the from address of the step', async () => {
      const { runtime, getSigner, getDefaultSigner } = setup();

      await run(runtime, { create2: true, from: FROM });

      expect(getSigner).toHaveBeenCalledTimes(1);
      expect(getSigner).toHaveBeenCalledWith(FROM);
      expect(getDefaultSigner).not.toHaveBeenCalled();
    });

    it('refuses a reverted deployment', async () => {
      const { h, runtime } = setup();
      h.receiptFields.push({ status: 'reverted' });

      const err = await run(runtime).catch((e) => e);

      expect(err.code).toEqual('TRANSACTION_REVERTED');
    });
  });
});
