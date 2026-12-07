import * as viem from 'viem';
import { validateConfig } from '../actions';
import { BLOCK_TIMESTAMP, makeHarness, TARGET, TX_HASH } from '../broadcast.test.harness';
import { makeArachnidCreate2Txn } from '../create2';
import { CannonError } from '../error';
import { ContractArtifact } from '../types';
import action from './deploy';
import { fakeCtx, stepRuntime } from './step.test.harness';
import { PackageReference } from '../package-reference';
import { AccessRecorderEngine } from '..';

const DEFAULT_ARACHNID_ADDRESS = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

// shared across the exec() happy-path cases below: they all deploy the same fakeAbi with the same args
const DEPLOY_ARGS = [viem.stringToHex('one', { size: 32 }), viem.stringToHex('two', { size: 32 }), { three: 'four' }];

describe('steps/deploy.ts', () => {
  const fakeAbi = [
    {
      inputs: [
        {
          internalType: 'bytes32',
          name: 'data',
          type: 'bytes32',
        },
        {
          internalType: 'bytes32',
          name: 'data',
          type: 'bytes32',
        },
        {
          name: 'data',
          type: 'tuple',
          components: [
            {
              type: 'string',
              name: 'testval',
            },
          ],
        },
      ],
      stateMutability: 'nonpayable',
      type: 'constructor',
    },
  ];
  const SALT = 'wohoo';
  const FROM = '0x1234123412341234123412341234123412341234';
  const DEPLOYED = '0x00000000000000000000000000000000000000d1';
  const stepInfo = { ref: new PackageReference('hello:1.0.0'), currentLabel: 'contract.Woot' };
  const artifact = { bytecode: '0xabcd', deployedBytecode: '0x01', abi: fakeAbi } as unknown as ContractArtifact;
  // a runtime on a fresh scripted node with the arachnid proxy deployed and the artifact of the steps
  const setup = () => {
    const h = makeHarness();
    h.code.set(DEFAULT_ARACHNID_ADDRESS, '0x01');
    return { h, ...stepRuntime(h, { getArtifact: async () => artifact }) };
  };

  describe('validate', () => {
    it('fails when not setting values', () => {
      expect(() => validateConfig(action.validate, {})).toThrow('Field: artifact');
    });

    it('fails when setting invalid value', () => {
      expect(() => validateConfig(action.validate, { artifact: 'Greeter', invalid: ['something'] })).toThrow(
        "Unrecognized key(s) in object: 'invalid'"
      );
    });
  });

  describe('configInject()', () => {
    it('injects all fields', async () => {
      const result = action.configInject(fakeCtx, {
        artifact: '<%= settings.a %><%= settings.b %>',

        from: '<%= settings.c %>',
        nonce: '<%= settings.d %>',
        abi: '<%= settings.c %><%= settings.d %>',
        args: ['<%= settings.d %><%= settings.a %>', { abc: '<%= settings.a %><%= settings.b %><%= settings.c %>' }],
        libraries: { dcba: '<%= settings.a %>' },

        // used to force new copy of a contract (not actually used)
        salt: '<%= settings.a %><%= settings.c %>',

        value: '<%= settings.b %><%= settings.d %>',
        overrides: {
          gasLimit: '<%= settings.gasLimit %>',
        },
      });

      expect(result).toStrictEqual({
        artifact: 'ab',

        from: 'c',
        nonce: 'd',
        abi: 'cd',
        args: ['da', { abc: 'abc' }],
        libraries: { dcba: 'a' },

        // used to force new copy of a contract (not actually used)
        salt: 'ac',

        value: 'bd',
        overrides: {
          gasLimit: '20000',
        },
      });
    });
  });

  describe('getState()', () => {
    it('resolves correct properties with minimal config', async () => {
      const result = await action.getState(
        setup().runtime,
        fakeCtx,
        { artifact: 'hello' },
        { ref: null, currentLabel: 'deploy.Deploy' }
      );

      expect(result).toContainEqual({
        bytecode: '0xabcd',
        args: [],
        salt: undefined,
        value: [], // for cannon spec, undefined or 0 value contract create resolves to empty array (dont ask)
      });
    });

    it('resolves correct even if there are libraries in the contract', async () => {
      // todo
    });

    it('resolves correct properties with maximal config', async () => {
      const result = await action.getState(
        setup().runtime,
        fakeCtx,
        {
          artifact: 'hello',
          args: ['one', 'two', { three: 'four' }],
          salt: 'wohoo',
          value: '1234',
        },
        { ref: null, currentLabel: 'deploy.Deploy' }
      );

      expect(result).toContainEqual({
        bytecode: '0xabcd',
        args: ['one', 'two', '{"three":"four"}'],
        salt: 'wohoo',
        value: '1234',
      });
    });
  });

  describe('getInputs()', () => {
    it('detects all usages', async () => {
      expect(
        action
          .getInputs(
            {
              artifact: '<%= contracts.a %>',
              abi: '<%= contracts.b %>',
              from: '<%= contracts.c %>',
              nonce: '<%= contracts.d %>',
              value: '<%= contracts.e %>',
              abiOf: ['<%= contracts.f %>', '<%= contracts.g %>'],
              args: ['<%= contracts.h %>', '<%= contracts.i %>'],
              salt: '<%= contracts.j %>',
            },
            new AccessRecorderEngine([])
          )
          .accesses.sort()
      ).toEqual([
        'contracts.a',
        'contracts.b',
        'contracts.c',
        'contracts.d',
        'contracts.e',
        'contracts.f',
        'contracts.g',
        'contracts.h',
        'contracts.i',
        'contracts.j',
      ]);
    });
  });

  describe('getOutputs()', () => {
    it('returns the contract that is outputted', () => {
      expect(
        action.getOutputs({ artifact: 'hello' }, { ref: new PackageReference('foo'), currentLabel: 'contract.Hello' })
      ).toEqual(['contracts.Hello', 'Hello']);
    });
  });

  describe('exec()', () => {
    const initcode = viem.encodeDeployData({ abi: fakeAbi, bytecode: '0xabcd', args: DEPLOY_ARGS });
    const [, CREATE2_ADDRESS] = makeArachnidCreate2Txn(SALT, initcode, DEFAULT_ARACHNID_ADDRESS);
    const baseConfig = { artifact: 'hello', args: DEPLOY_ARGS, salt: SALT, value: '1234' };
    const run = (runtime: ReturnType<typeof setup>['runtime'], config: Record<string, unknown> = {}) =>
      action.exec(runtime, fakeCtx, { ...baseConfig, ...config } as any, stepInfo);

    describe('when create2 = true', () => {
      it('deploys through the arachnid proxy', async () => {
        const { h, runtime } = setup();

        const result = await run(runtime, { create2: true });

        expect(result.contracts!.Woot).toMatchObject({
          address: CREATE2_ADDRESS,
          deployTxnHash: h.receipts[0],
          deployTxnBlockNumber: '1',
          deployTimestamp: BigInt(BLOCK_TIMESTAMP).toString(),
          gasUsed: 21000,
          gasCost: '1',
        });
        const signed = h.signedTxns();
        expect(signed).toHaveLength(1);
        expect(signed[0].to?.toLowerCase()).toEqual(DEFAULT_ARACHNID_ADDRESS.toLowerCase());
        expect(signed[0].data).toEqual(viem.concatHex([viem.keccak256(viem.toBytes(SALT)), initcode]));
      });

      it('signs with the default signer seeded by the deploy transaction and salt', async () => {
        const { runtime, getSigner, getDefaultSigner } = setup();

        await run(runtime, { create2: true });

        expect(getDefaultSigner).toHaveBeenCalledTimes(1);
        expect(getDefaultSigner).toHaveBeenCalledWith({ data: initcode }, SALT);
        expect(getSigner).not.toHaveBeenCalled();
      });

      it('signs with the from address of the step', async () => {
        const { runtime, getSigner, getDefaultSigner } = setup();

        await run(runtime, { create2: true, from: FROM });

        expect(getSigner).toHaveBeenCalledTimes(1);
        expect(getSigner).toHaveBeenCalledWith(FROM);
        expect(getDefaultSigner).not.toHaveBeenCalled();
      });

      it('passes the gas limit of the step', async () => {
        const { h, runtime } = setup();

        await run(runtime, { create2: true, overrides: { gasLimit: '123000' } });

        expect(h.signedTxns()[0].gas).toBe(123000n);
      });

      it('refuses code at the create2 address and sends nothing', async () => {
        const { h, runtime, getSigner, getDefaultSigner } = setup();
        h.code.set(CREATE2_ADDRESS, '0xabcdef');

        const err = await run(runtime, { create2: true }).catch((e) => e);

        expect(err).toBeInstanceOf(CannonError);
        expect(err.code).toEqual('CREATE2_COLLISION');
        expect(err.message).toContain(`The contract at the create2 destination ${CREATE2_ADDRESS} is already deployed`);
        expect(err.message).toContain('add \'ifExists = "continue"\' to the step definition');
        expect(h.rawSends).toHaveLength(0);
        expect(getDefaultSigner).not.toHaveBeenCalled();
        expect(getSigner).not.toHaveBeenCalled();
      });

      it('keeps code at the create2 address with ifExists continue and sends nothing', async () => {
        const { h, runtime, getSigner, getDefaultSigner } = setup();
        h.code.set(CREATE2_ADDRESS, '0xabcdef');

        const result = await run(runtime, { create2: true, ifExists: 'continue' });

        expect(result.contracts!.Woot).toMatchObject({
          address: CREATE2_ADDRESS,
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

      it('simulates a plain deployment when the create2 deployment reverts', async () => {
        const { h, runtime, getDefaultSigner } = setup();
        h.receiptFields.push({ status: 'reverted' });

        await expect(run(runtime, { create2: true, overrides: { gasLimit: '123000' } })).rejects.toThrow(
          'The CREATE2 contract seems to be failing in the constructor'
        );

        // the one send is the create2 one; the simulation ran after it and chose the same default signer again
        expect(h.rawSends).toHaveLength(1);
        expect(h.signedTxns()[0].to?.toLowerCase()).toEqual(DEFAULT_ARACHNID_ADDRESS.toLowerCase());
        expect(getDefaultSigner).toHaveBeenCalledTimes(2);
        expect(getDefaultSigner).toHaveBeenNthCalledWith(1, { data: initcode }, SALT);
        expect(getDefaultSigner).toHaveBeenNthCalledWith(2, { data: initcode }, SALT);
      });

      it('surfaces the revert reason of the simulation when the create2 deployment reverts', async () => {
        const { h, runtime } = setup();
        h.receiptFields.push({ status: 'reverted' });
        // the first prepare belongs to the create2 send, the second to the simulation of a plain deployment
        const prepare = h.provider.prepareTransactionRequest;
        const spy = jest
          .spyOn(h.provider, 'prepareTransactionRequest')
          .mockImplementationOnce(prepare)
          .mockRejectedValueOnce(new Error('execution reverted: boom'));

        await expect(run(runtime, { create2: true })).rejects.toThrow('boom');

        expect(spy).toHaveBeenCalledTimes(2);
        expect(h.rawSends).toHaveLength(1);
      });

      it('refuses a malformed gas limit', async () => {
        const { h, runtime } = setup();

        await expect(run(runtime, { create2: true, overrides: { gasLimit: '12k' } })).rejects.toThrow(
          'overrides.gasLimit must be a non-negative integer string'
        );
        expect(h.rawSends).toHaveLength(0);
      });
    });

    describe('when create2 = false', () => {
      it('deploys and takes the address from the receipt', async () => {
        const { h, runtime } = setup();
        h.receiptFields.push({ contractAddress: DEPLOYED });

        const result = await run(runtime, { highlight: true });

        expect(result.contracts!.Woot).toStrictEqual({
          abi: fakeAbi,
          address: viem.getAddress(DEPLOYED),
          constructorArgs: DEPLOY_ARGS,
          contractName: undefined,
          deployTxnHash: h.receipts[0],
          deployTxnBlockNumber: '1',
          deployTimestamp: BigInt(BLOCK_TIMESTAMP).toString(),
          deployedOn: 'contract.Woot',
          linkedLibraries: {},
          sourceName: undefined,
          highlight: true,
          gasCost: '1',
          gasUsed: 21000,
        });
        const signed = h.signedTxns();
        expect(signed).toHaveLength(1);
        expect(signed[0].to).toBeUndefined();
        expect(signed[0].data).toEqual(initcode);
      });

      it('signs with the default signer seeded by the deploy transaction and salt', async () => {
        const { h, runtime, getSigner, getDefaultSigner } = setup();
        h.receiptFields.push({ contractAddress: DEPLOYED });

        await run(runtime, { overrides: { gasLimit: '123000' } });

        expect(getDefaultSigner).toHaveBeenCalledTimes(1);
        expect(getDefaultSigner).toHaveBeenCalledWith({ data: initcode }, SALT);
        expect(getSigner).not.toHaveBeenCalled();
        expect(h.signedTxns()[0].gas).toBe(123000n);
      });

      it('signs with the from address of the step', async () => {
        const { h, runtime, getSigner, getDefaultSigner } = setup();
        h.receiptFields.push({ contractAddress: DEPLOYED });

        await run(runtime, { from: FROM });

        expect(getSigner).toHaveBeenCalledTimes(1);
        expect(getSigner).toHaveBeenCalledWith(FROM);
        expect(getDefaultSigner).not.toHaveBeenCalled();
      });

      it('refuses a reverted deployment', async () => {
        const { h, runtime } = setup();
        h.receiptFields.push({ status: 'reverted' });

        const err = await run(runtime).catch((e) => e);

        expect(err).toBeInstanceOf(CannonError);
        expect(err.code).toEqual('TRANSACTION_REVERTED');
        expect(h.rawSends).toHaveLength(1);
      });

      it('skips a deployment whose nonce is already used', async () => {
        const { h, runtime, getSigner, getDefaultSigner } = setup();
        h.setPendingNonce('0x5');

        const result = await run(runtime, { from: FROM, nonce: '1' });

        expect(result.contracts!.Woot).toMatchObject({
          address: viem.getContractAddress({ from: FROM, nonce: 1n }),
          deployTxnHash: '',
        });
        expect(h.rawSends).toHaveLength(0);
        expect(getSigner).not.toHaveBeenCalled();
        expect(getDefaultSigner).not.toHaveBeenCalled();
      });
    });
  });

  describe('importExisting', () => {
    const rx = (fields: Record<string, unknown> = {}) =>
      ({ transactionHash: TX_HASH, contractAddress: DEPLOYED, blockNumber: 1234n, ...fields } as any);

    // the scripted node answers no transaction lookups of a deployment, so the reads are replaced here
    const withReads = (tx: Record<string, unknown>, receipt: unknown) => {
      const { runtime } = setup();
      jest.spyOn(runtime.provider, 'getTransaction').mockResolvedValue(tx as any);
      jest.spyOn(runtime.provider, 'getTransactionReceipt').mockResolvedValue(receipt as any);
      jest.spyOn(runtime.provider, 'getBlock').mockResolvedValue({ timestamp: 1234123412n } as any);
      return runtime;
    };

    it('throws if more than one existing key supplied', async () => {
      await expect(() =>
        action.importExisting(setup().runtime, fakeCtx, {} as any, { currentLabel: 'foo' } as any, ['one', 'two'])
      ).rejects.toThrow('can only be deployed on one transaction');
    });

    it('works for normal contract creation', async () => {
      const runtime = withReads({ hash: TX_HASH, blockNumber: 1234 }, rx());

      const result = await action.importExisting(
        runtime,
        fakeCtx,
        { artifact: 'hello' } as any,
        { currentLabel: 'contract.Woot' } as any,
        [TX_HASH]
      );

      expect(result).toMatchObject({
        contracts: { Woot: { address: viem.getAddress(DEPLOYED), deployTxnHash: TX_HASH } },
      });
    });

    it('works for create2 contract creation', async () => {
      const tx = {
        hash: TX_HASH,
        blockNumber: 1234,
        to: '0x1234567890123456789012345678901234567890',
        input: viem.concat([viem.zeroHash, '0x1234']),
      };
      const runtime = withReads(tx, rx({ contractAddress: null }));

      const expectedAddress = viem.getContractAddress({
        opcode: 'CREATE2',
        from: tx.to as any,
        salt: viem.zeroHash,
        bytecode: '0x1234',
      });

      const result = await action.importExisting(
        runtime,
        fakeCtx,
        { artifact: 'hello' } as any,
        { currentLabel: 'contract.Woot' } as any,
        [TX_HASH]
      );

      expect(result).toMatchObject({
        contracts: { Woot: { address: expectedAddress, deployTxnHash: TX_HASH } },
      });
    });

    it('throws if transaction not a contract creation', async () => {
      const tx = { hash: TX_HASH, blockNumber: 1234, to: TARGET, input: '0x' };
      const runtime = withReads(tx, rx({ contractAddress: null }));

      await expect(() =>
        action.importExisting(runtime, fakeCtx, { artifact: 'hello' } as any, { currentLabel: 'contract.Woot' } as any, [
          TX_HASH,
        ])
      ).rejects.toThrow('does not appear to deploy a contract');
    });
  });
});
