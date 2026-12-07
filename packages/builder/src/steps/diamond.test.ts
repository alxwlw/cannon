import * as viem from 'viem';
import { fixtureContractData, fixtureCtx } from '../../test/fixtures';
import { BLOCK_TIMESTAMP, makeHarness, rawNonces } from '../broadcast.test.harness';
import { makeArachnidCreate2Txn } from '../create2';
import { PackageReference } from '../package-reference';
import action from './diamond';
import DiamondAbi from '../abis/diamond/Diamond.json';
import WipeAbi from '../abis/diamond/DiamondWipeAndPaveFacet.json';
import CutAbi from '../abis/diamond/DiamondCutFacet.json';
import LoupeAbi from '../abis/diamond/DiamondLoupeFacet.json';
import OwnershipAbi from '../abis/diamond/OwnershipFacet.json';
import { stepRuntime } from './step.test.harness';

const ARACHNID = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const TARGET_FROM = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

describe('steps/diamond.ts', () => {
  const SALT = 'is.salty';
  const OWNER = '0x1234123412341234123412341234123412341234';
  const step = { ref: new PackageReference('diamond-test:0.0.0'), currentLabel: 'diamond.Hub' };
  const facet = { ...fixtureContractData('Greeter'), contractName: 'Facet' };
  const config = {
    contracts: ['Facet'],
    salt: SALT,
    diamondArgs: { owner: OWNER, init: viem.zeroAddress, initCalldata: '0x' },
  };
  // facets in the order the step deploys them, then the proxy
  const LABELS = ['HubOwnershipFacet', 'HubDiamondLoupeFacet', 'HubDiamondCutFacet', 'HubDiamondWipeAndPaveFacet', 'Hub'];
  const FACET_NAMES = ['OwnershipFacet', 'DiamondLoupeFacet', 'DiamondCutFacet', 'DiamondWipeAndPaveFacet', 'Diamond'];

  // a runtime on a fresh scripted node with the arachnid proxy deployed
  const setup = () => {
    const h = makeHarness();
    h.code.set(ARACHNID, '0x01');
    return { h, ...stepRuntime(h) };
  };
  const first = (runtime: ReturnType<typeof setup>['runtime'], extra: Record<string, unknown> = {}) =>
    action.exec(runtime, fixtureCtx({ contracts: { Facet: facet } }), { ...config, ...extra } as any, step);
  const rerun = (runtime: ReturnType<typeof setup>['runtime'], built: Awaited<ReturnType<typeof first>>) =>
    action.exec(runtime, fixtureCtx({ contracts: { Facet: facet, ...built.contracts } }), config as any, step);
  // the create2 address and the transaction a signed deployment stands for
  const deployedBy = (raw: viem.TransactionSerializableGeneric) => {
    const initcode = viem.sliceHex(raw.data!, 32);
    const salt = viem.slice(raw.data!, 0, 32);
    return makeArachnidCreate2Txn(salt, initcode, ARACHNID)[1];
  };

  it('deploys the facets and the proxy through the arachnid proxy, then cuts', async () => {
    const { h, runtime } = setup();

    const res = await first(runtime);

    const signed = h.signedTxns();
    expect(signed).toHaveLength(6);
    expect(Object.keys(res.contracts!).sort()).toEqual([...LABELS].sort());
    LABELS.forEach((label, i) => {
      expect(signed[i].to?.toLowerCase()).toEqual(ARACHNID.toLowerCase());
      expect(res.contracts![label]).toMatchObject({
        address: deployedBy(signed[i]),
        deployedOn: step.currentLabel,
        deployTxnHash: h.receipts[i],
        deployTxnBlockNumber: '1',
        deployTimestamp: BigInt(BLOCK_TIMESTAMP).toString(),
        contractName: FACET_NAMES[i],
        gasUsed: 21000,
        gasCost: '1',
      });
    });
    // the cut is the last send and goes to the proxy
    expect(signed[5].to?.toLowerCase()).toEqual(res.contracts!.Hub.address.toLowerCase());
    expect(res.txns).toEqual({
      Hub_diamondCut: {
        hash: h.receipts[5],
        events: {},
        deployedOn: step.currentLabel,
        gasUsed: 21000,
        gasCost: '1',
        signer: TARGET_FROM,
      },
    });
  });

  const selectorsOf = (abi: viem.Abi) =>
    abi.filter((i): i is viem.AbiFunction => i.type === 'function').map((i) => viem.toFunctionSelector(i));
  const BASE = [OwnershipAbi, LoupeAbi, CutAbi, WipeAbi];

  it('cuts the base facets and the configured facet, and passes init to the cut', async () => {
    const { h, runtime } = setup();
    const res = await first(runtime);

    const cut = viem.decodeFunctionData({ abi: WipeAbi.abi as viem.Abi, data: h.signedTxns()[5].data! });
    expect(cut.functionName).toEqual('diamondWipeAndPave');
    const expected = [
      ...BASE.map((f, i) => ({
        action: 0,
        facetAddress: res.contracts![LABELS[i]].address,
        functionSelectors: selectorsOf(f.abi as viem.Abi),
      })),
      { action: 0, facetAddress: viem.getAddress(facet.address), functionSelectors: selectorsOf(facet.abi) },
    ];
    expect(cut.args).toEqual([expected, viem.zeroAddress, '0x']);
    expect(expected[4].functionSelectors.length).toBeGreaterThan(0);
  });

  it('deploys each contract with its own create2 salt and the proxy with its constructor args', async () => {
    const { h, runtime } = setup();
    const res = await first(runtime);

    const signed = h.signedTxns();
    const saltOf = (i: number) => viem.slice(signed[i].data!, 0, 32);
    for (let i = 0; i < 4; i++) expect(saltOf(i)).toEqual(viem.keccak256(viem.toBytes('')));
    expect(saltOf(4)).toEqual(viem.keccak256(viem.toBytes(SALT)));

    const addFacets = BASE.map((f, i) => ({
      action: 0,
      facetAddress: res.contracts![LABELS[i]].address,
      functionSelectors: selectorsOf(f.abi as viem.Abi),
    }));
    const ctor = (DiamondAbi.abi as viem.Abi).find((i) => i.type === 'constructor') as Extract<
      viem.Abi[number],
      { type: 'constructor' }
    >;
    const args = viem.encodeAbiParameters(ctor.inputs, [addFacets, config.diamondArgs]);
    expect(viem.sliceHex(signed[4].data!, 32).endsWith(args.slice(2))).toBe(true);
  });

  it('signs the deployments with the default signer seeded by the salt', async () => {
    const { runtime, getDefaultSigner } = setup();

    await first(runtime);

    expect(getDefaultSigner).toHaveBeenCalledTimes(1);
    expect(getDefaultSigner).toHaveBeenCalledWith({ data: viem.keccak256(viem.encodePacked(['string'], [SALT])) }, SALT);
  });

  it('signs the cut with the owner', async () => {
    const { runtime, getSigner, getDefaultSigner } = setup();

    await first(runtime);

    expect(getSigner).toHaveBeenCalledTimes(1);
    expect(getSigner).toHaveBeenCalledWith(OWNER);
    // the default signer is for the deployments only, called once before them
    expect(getDefaultSigner.mock.invocationCallOrder[0]).toBeLessThan(getSigner.mock.invocationCallOrder[0]);
  });

  it('passes the gas limit of the step to every send', async () => {
    const { h, runtime } = setup();

    await first(runtime, { overrides: { gasLimit: '900000' } });

    expect(h.signedTxns().map((t) => t.gas)).toEqual(Array(6).fill(900000n));
  });

  it('signs the sends with consecutive nonces', async () => {
    const { h, runtime } = setup();

    await first(runtime);

    const nonces = rawNonces(h);
    expect(nonces).toHaveLength(6);
    expect(nonces).toEqual(nonces.map((_, i) => nonces[0] + i));
  });

  it('retries the block read of a facet deployment', async () => {
    const { h, runtime } = setup();
    h.blockErrors.push(new Error('header not found'));

    await first(runtime);

    expect(h.rawSends).toHaveLength(6);
    expect(h.calls.eth_getBlockByHash).toBe(h.rawSends.length + 1);
  });

  it('keeps facets whose code already exists', async () => {
    const built = await first(setup().runtime);
    const { h, runtime, getDefaultSigner, getSigner } = setup();
    for (const label of LABELS) h.code.set(built.contracts![label].address as viem.Address, '0x60806040');

    const res = await first(runtime);

    expect(h.rawSends).toHaveLength(1);
    expect(h.signedTxns()[0].to?.toLowerCase()).toEqual(built.contracts!.Hub.address.toLowerCase());
    for (const label of LABELS) {
      expect(res.contracts![label]).toMatchObject({
        address: built.contracts![label].address,
        deployTxnHash: '',
        deployTxnBlockNumber: '',
        deployTimestamp: '',
        gasUsed: 0,
        gasCost: '0',
      });
    }
    // the deploy signer is chosen once up front for the preflight, but no facet is sent with it
    expect(getSigner).toHaveBeenCalledTimes(1);
    expect(getSigner).toHaveBeenCalledWith(OWNER);
    expect(getDefaultSigner).toHaveBeenCalledTimes(1);
  });

  it('cuts an already deployed diamond with the owner only', async () => {
    const built = await first(setup().runtime);
    const { h, runtime, getDefaultSigner, getSigner } = setup();

    const res = await rerun(runtime, built);

    expect(h.rawSends).toHaveLength(1);
    expect(h.signedTxns()[0].to?.toLowerCase()).toEqual(built.contracts!.Hub.address.toLowerCase());
    expect(Object.keys(res.contracts!).sort()).toEqual([...LABELS].sort());
    expect(res.txns!.Hub_diamondCut.hash).toEqual(h.receipts[0]);
    expect(getSigner).toHaveBeenCalledTimes(1);
    expect(getSigner).toHaveBeenCalledWith(OWNER);
    expect(getDefaultSigner).not.toHaveBeenCalled();
  });

  it('refuses a reverted facet deployment', async () => {
    const { h, runtime } = setup();
    h.receiptFields.push({ status: 'reverted' });

    const err = await first(runtime).catch((e) => e);

    expect(err.code).toEqual('TRANSACTION_REVERTED');
    expect(h.rawSends).toHaveLength(1);
  });

  it('wraps a reverted cut', async () => {
    const built = await first(setup().runtime);
    const { h, runtime } = setup();
    h.receiptFields.push({ status: 'reverted' });

    const err = await rerun(runtime, built).catch((e) => e);

    expect(err.message).toContain('failed to cut (upgrade) the diamond');
    expect(err.message).toContain('reverted');
    expect(h.rawSends).toHaveLength(1);
  });
});
