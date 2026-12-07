import * as viem from 'viem';
import { fixtureContractData, fixtureCtx } from '../../test/fixtures';
import { BLOCK_TIMESTAMP, makeHarness, rawNonces } from '../broadcast.test.harness';
import { makeArachnidCreate2Txn } from '../create2';
import { PackageReference } from '../package-reference';
import action from './diamond';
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
    // only the owner signs: no facet is sent, so the deploy signer is chosen lazily and never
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
