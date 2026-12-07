import _ from 'lodash';
import * as viem from 'viem';
import { validateConfig } from '../actions';
import action from './invoke';
import { makeHarness, BLOCK_TIMESTAMP, TARGET } from '../broadcast.test.harness';
import { fakeCtx, stepRuntime } from './step.test.harness';
import { PackageReference } from '../package-reference';
import { AccessRecorderEngine } from '..';

describe('steps/invoke.ts', () => {
  const fakeContractInfo = {
    contracts: {
      What: {
        address: '0x0987098709870987098709870987098709870978',
        abi: [],
      },
      Woot: {
        address: '0xabcdabcdabcdabcdabcdabcdabcdabcdabcdabcd',
        abi: [
          {
            inputs: [
              {
                internalType: 'address',
                name: 'firstArg',
                type: 'address',
              },
              {
                internalType: 'address',
                name: 'secondArg',
                type: 'address',
              },
            ],
            name: 'SomethingHappened',
            type: 'event',
          },
          {
            inputs: [
              {
                internalType: 'address',
                name: 'firstArg',
                type: 'address',
              },
              {
                // without name triggers viem to parse the event differently
                internalType: 'address',
                type: 'address',
              },
            ],
            name: 'SomethingElseHappened',
            type: 'event',
          },
          {
            inputs: [],
            name: 'owner',
            outputs: [{ internalType: 'address', name: '', type: 'address' }],
            stateMutability: 'view',
            type: 'function',
          },
          {
            inputs: [
              {
                internalType: 'address',
                name: 'firstArg',
                type: 'string',
              },
              {
                internalType: 'address',
                name: 'secondArg',
                type: 'string',
              },
              {
                internalType: 'address',
                name: 'thirdArg',
                type: 'string',
              },
            ],
            name: 'something',
            outputs: [],
            stateMutability: 'nonpayable',
            type: 'function',
          },
        ],
        deployTxn: '0x',
      },
    },
  };

  const fakeRuntime = stepRuntime(makeHarness()).runtime;

  describe('validate', () => {
    it('fails when not setting values', () => {
      expect(() => validateConfig(action.validate, {})).toThrow('Field: target');
    });

    it('fails when setting invalid value', () => {
      expect(() => validateConfig(action.validate, { target: 'owner()', invalid: ['something'] })).toThrow(
        "Unrecognized key(s) in object: 'invalid'"
      );
    });
  });

  describe('configInject()', () => {
    it('injects all fields', async () => {
      const result = action.configInject(fakeCtx, {
        target: ['<%= settings.a %>'],
        func: '<%= settings.b %>',
        from: '<%= settings.c %>',
        abi: '<%= settings.c %><%= settings.d %>',
        args: ['<%= settings.d %><%= settings.a %>', { abc: '<%= settings.a %><%= settings.b %><%= settings.c %>' }],

        value: '<%= settings.b %><%= settings.d %>',
        overrides: {
          gasLimit: '<%= settings.gasLimit %>',
        },
      });

      expect(result).toStrictEqual({
        target: ['a'],
        func: 'b',
        from: 'c',
        abi: 'cd',
        args: ['da', { abc: 'abc' }],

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
        fakeRuntime,
        _.merge({}, fakeContractInfo, fakeCtx),
        {
          target: ['Woot'],
          func: 'something',
        },
        { ref: null, currentLabel: 'invoke.Invoke' }
      );

      expect(result).toContainEqual({
        to: [fakeContractInfo.contracts.Woot.address],
        func: 'something',
        args: undefined,
        value: '0',
      });
    });

    it('resolves correct properties with maximal config', async () => {
      const result = await action.getState(
        fakeRuntime,
        _.merge({}, fakeContractInfo, fakeCtx),
        {
          target: ['Woot'],
          func: 'something',
          args: ['split', { wave: 'form' }],
          value: '1234',
        },
        { ref: null, currentLabel: 'invoke.Invoke' }
      );

      expect(result).toContainEqual({
        to: [fakeContractInfo.contracts.Woot.address],
        func: 'something',
        args: ['"split"', '{"wave":"form"}'],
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
              target: ['a'],
              abi: '<%= contracts.b %>',
              from: '<%= contracts.c %>',
              func: '<%= contracts.d %>',
              value: '<%= contracts.e %>',
              factory: { whop: { event: '<%= contracts.f %>', arg: 0, artifact: '<%= contracts.g %>' } },
              args: ['<%= contracts.h %>', '<%= contracts.i %>'],
              overrides: { gasLimit: '<%= contracts.j %>' },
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
        action.getOutputs(
          {
            target: 'hello',
            func: 'wohoo',
            factory: { something: { event: 'whoop', arg: 0 } },
            extra: { else: { event: 'arst', arg: 1 } },
          },
          { ref: new PackageReference('fun:1.0.0'), currentLabel: 'invoke.Hello' }
        )
      ).toEqual(['txns.Hello', 'contracts.something', 'something', 'settings.else', 'extras.else']);
    });
  });


  describe('exec()', () => {
    const woot = fakeContractInfo.contracts.Woot;
    const somethingAbi = woot.abi.find((v) => v.type === 'function' && v.name === 'something');
    const somethingArgs = ['foo', { bar: 'baz' }, 'foobar'];
    const stepInfo = { ref: new PackageReference('fun:1.0.0'), currentLabel: 'invoke.something' };
    // distinct from the target of the harness, which is the default `from` of its receipts
    const SENDER = '0x0987098709870987098709870987098709870978';
    const OWNER = '0x1111222233334444555566667777888899990000';
    const FROM = '0x2222333344445555666677778888999900001111';

    function setup() {
      const h = makeHarness();
      h.code.set(woot.address as viem.Address, '0x01');
      return { h, ...stepRuntime(h) };
    }

    const run = (runtime: ReturnType<typeof stepRuntime>['runtime'], config: Record<string, unknown> = {}) =>
      action.exec(
        runtime,
        _.merge({}, fakeContractInfo, fakeCtx),
        { target: ['Woot'], func: 'something', args: somethingArgs, ...config } as any,
        stepInfo
      );

    it('sends the call with the value and gas limit of the step', async () => {
      const { h, runtime } = setup();

      await run(runtime, { value: '5', overrides: { gasLimit: '150000' } });

      const signed = h.signedTxns();
      expect(signed).toHaveLength(1);
      expect(signed[0]).toMatchObject({
        to: woot.address,
        data: viem.encodeFunctionData({ abi: [somethingAbi], functionName: 'something', args: somethingArgs }),
        value: 5n,
        gas: 150000n,
      });
    });

    it('parses the events of the receipt and writes the transaction', async () => {
      const { h, runtime } = setup();
      h.receiptFields.push({
        from: SENDER,
        gasUsed: 33000n,
        effectiveGasPrice: 7n,
        logs: [
          {
            address: woot.address,
            data: '0x00000000000000000000000012341234123412341234123412341234123412340000000000000000000000005678567856785678567856785678567856785678',
            topics: ['0x9b147922a677a436de7b494824cce084dbfaea7af985f77b90efbb838054176a'],
          },
          {
            address: woot.address,
            data: '0x00000000000000000000000012341234123412341234123412341234123412340000000000000000000000006678567856785678567856785678567856785678',
            topics: ['0x5982b9f44b13456ee27cfabc93fb4d6bbc63639124ec74a6debe6595a2076420'],
          },
        ] as any,
      });

      const result = await run(runtime, {
        overrides: { gasLimit: '150000' },
        factory: {
          Whoof: {
            event: 'SomethingHappened',
            arg: 1,
            abiOf: ['Woot', 'What'],
            constructorArgs: ['whoot'],
          },
          Whoofy: {
            event: 'SomethingElseHappened',
            arg: 1,
            abiOf: ['Woot', 'What'],
            constructorArgs: ['whoot'],
          },
        },
      });

      expect(result.contracts).toStrictEqual({
        Whoof: {
          address: '0x5678567856785678567856785678567856785678',
          constructorArgs: ['whoot'],
          abi: woot.abi,
          contractName: '',
          deployTimestamp: '',
          deployTxnBlockNumber: '',
          deployTxnHash: '',
          deployedOn: 'invoke.something',
          sourceName: '',
          gasCost: '0',
          gasUsed: 0,
        },
        Whoofy: {
          address: '0x6678567856785678567856785678567856785678',
          constructorArgs: ['whoot'],
          abi: woot.abi,
          contractName: '',
          deployTimestamp: '',
          deployTxnBlockNumber: '',
          deployTxnHash: '',
          deployedOn: 'invoke.something',
          sourceName: '',
          gasCost: '0',
          gasUsed: 0,
        },
      });

      const txn = result.txns!.something;
      expect(txn.events.SomethingHappened[0].args).toEqual([
        '0x1234123412341234123412341234123412341234',
        '0x5678567856785678567856785678567856785678',
      ]);
      expect(txn.events.SomethingElseHappened[0].args).toEqual([
        '0x1234123412341234123412341234123412341234',
        '0x6678567856785678567856785678567856785678',
      ]);
      expect(txn).toMatchObject({
        hash: viem.keccak256(h.rawSends[0]),
        blockNumber: '1',
        timestamp: BigInt(BLOCK_TIMESTAMP).toString(),
        deployedOn: 'invoke.something',
        gasUsed: 33000,
        gasCost: '7',
        signer: viem.getAddress(SENDER),
      });
    });

    it('signs with the from address of the step', async () => {
      const { runtime, getSigner, getDefaultSigner } = setup();

      await run(runtime, { from: FROM });

      expect(getSigner).toHaveBeenCalledTimes(1);
      expect(getSigner).toHaveBeenCalledWith(FROM);
      expect(getDefaultSigner).not.toHaveBeenCalled();
    });

    it('signs with the default signer seeded by an empty transaction', async () => {
      const { runtime, getSigner, getDefaultSigner } = setup();

      await run(runtime);

      expect(getDefaultSigner).toHaveBeenCalledTimes(1);
      expect(getDefaultSigner).toHaveBeenCalledWith({}, '');
      expect(getSigner).not.toHaveBeenCalled();
    });

    it('signs a fromCall with the owner the contract returns', async () => {
      const { h, runtime, getSigner } = setup();
      h.callResults.push(viem.encodeAbiParameters([{ type: 'address' }], [OWNER]));

      await run(runtime, { fromCall: { func: 'owner' } });

      // the default signer is chosen for the step itself; only the owner of the call is looked up by address
      expect(getSigner).toHaveBeenCalledTimes(1);
      expect(getSigner).toHaveBeenCalledWith(viem.getAddress(OWNER));
      expect(h.callRequests).toHaveLength(1);
      expect(h.callRequests[0]).toMatchObject({
        to: woot.address,
        data: viem.encodeFunctionData({ abi: woot.abi, functionName: 'owner' }),
      });
      expect(h.signedTxns()).toHaveLength(1);
    });

    it('refuses a reverted call', async () => {
      const { h, runtime } = setup();
      h.receiptFields.push({ status: 'reverted' });

      await expect(run(runtime)).rejects.toMatchObject({ code: 'TRANSACTION_REVERTED' });

      // the call was sent once, and the refusal comes before the block is read
      expect(h.rawSends).toHaveLength(1);
      expect(h.calls.eth_getBlockByHash).toBeUndefined();
    });
  });
});
