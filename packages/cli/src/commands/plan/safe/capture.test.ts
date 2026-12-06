import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import { ChainDefinition, RawChainDefinition } from '@usecannon/builder';
import { spawnAnvil } from '../__fixtures__/anvil';
import fixture from '../__fixtures__/PlanFixture.json';
import { buildFixtureRecord, fixtureClients, fixtureSources, fixtureStorage } from '../__fixtures__/record';
import { forkAt, Fork } from '../fork';
import { captureBuild } from './capture';

const CHAIN_ID = 13370;
const SAFE = viem.getAddress('0x0000000000000000000000000000000000005afe');
const OTHER = viem.getAddress('0x0000000000000000000000000000000000000b0b');

const setValue = (v: string) =>
  viem.encodeFunctionData({ abi: fixture.abi as viem.Abi, functionName: 'setValue', args: [BigInt(v)] });

// each test deploys at its own CREATE2 address (the salt): the live chain is shared and a second deploy would collide
const base = (name: string): RawChainDefinition => ({
  name,
  version: '1.0.0',
  deploy: { fixture: { artifact: 'PlanFixture', args: [SAFE], create2: true, salt: name } },
  invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
});

describe('captureBuild', () => {
  let live: { url: string; stop(): Promise<void> };
  let clients: ReturnType<typeof fixtureClients>;
  let fork: Fork | undefined;

  beforeAll(async () => {
    live = await spawnAnvil({ chainId: CHAIN_ID });
    clients = fixtureClients(live.url, CHAIN_ID);
  }, 60_000);

  afterEach(async () => {
    jest.restoreAllMocks();
    await fork?.close();
    fork = undefined;
  }, 60_000);

  afterAll(async () => {
    await live?.stop();
  }, 60_000);

  const run = async (name: string, next: RawChainDefinition) => {
    const storage = fixtureStorage();
    const built = await buildFixtureRecord(live.url, base(name), storage);
    const sources = await fixtureSources(live.url, storage);
    fork = await forkAt(live.url, { chainId: CHAIN_ID, block: sources.chain.blockNumber });
    const capture = await captureBuild({
      record: built.record,
      def: new ChainDefinition(next),
      chainId: CHAIN_ID,
      fork,
      storage: sources.storage,
      getArtifact: (n) => sources.artifact(n, 'cannonfile.toml'),
      defaultSigner: SAFE,
    });
    return { capture, built };
  };

  it('captures the sends of the changed steps in order, with step and sender', async () => {
    const next = base('capture-order');
    next.invoke!.setValue.args = ['43'];
    next.invoke!.fromOther = {
      target: ['fixture'],
      func: 'setValue',
      args: ['44'],
      from: OTHER.toLowerCase(),
      depends: ['invoke.setValue'],
    };
    next.invoke!.afterOther = { target: ['fixture'], func: 'setValue', args: ['45'], depends: ['invoke.fromOther'] };

    const { capture, built } = await run('capture-order', next);

    const to = built.addresses.fixture;
    expect(capture.txs).toEqual([
      { step: 'invoke.setValue', from: SAFE, to, data: setValue('43'), value: 0n },
      { step: 'invoke.fromOther', from: OTHER, to, data: setValue('44'), value: 0n },
      { step: 'invoke.afterOther', from: SAFE, to, data: setValue('45'), value: 0n },
    ]);
    expect(Object.fromEntries(capture.failed)).toEqual({});
    expect(capture.unattributed).toEqual([]);
    expect(Object.keys(capture.state)).toEqual(expect.arrayContaining(['deploy.fixture', 'invoke.afterOther']));
  }, 120_000);

  it('a step that reverts on the fork is failed, and the build goes on', async () => {
    const next = base('capture-revert');
    next.invoke!.setValue.args = ['43'];
    // setValue is not payable
    next.invoke!.pay = { target: ['fixture'], func: 'setValue', args: ['1'], value: '1', depends: ['invoke.setValue'] };
    next.invoke!.independent = { target: ['fixture'], func: 'setValue', args: ['46'], depends: ['invoke.setValue'] };

    const { capture } = await run('capture-revert', next);

    expect(Array.from(capture.failed.keys())).toEqual(['invoke.pay']);
    expect(capture.failed.get('invoke.pay')).toMatch(/revert/i);
    expect(capture.txs.map((t) => t.step)).toContain('invoke.independent');
    expect(capture.txs.find((t) => t.step === 'invoke.independent')!.data).toBe(setValue('46'));
  }, 120_000);

  it('keeps the value of a send', async () => {
    const next = base('capture-value');
    // a call to an account without code succeeds with any value
    next.invoke!.pay = {
      target: [OTHER.toLowerCase()],
      abi: 'fixture',
      func: 'setValue',
      args: ['1'],
      value: '7',
      depends: ['invoke.setValue'],
    } as any;

    const { capture } = await run('capture-value', next);

    expect(Object.fromEntries(capture.failed)).toEqual({});
    expect(capture.txs).toEqual([{ step: 'invoke.pay', from: SAFE, to: OTHER, data: setValue('1'), value: 7n }]);
  }, 120_000);

  it('sends nothing to the live chain and writes nothing outside memory', async () => {
    const next = base('capture-quiet');
    next.invoke!.setValue.args = ['43'];
    next.clone = {
      sub: { source: 'capture-quiet-sub:1.0.0', target: 'capture-quiet-copy:1.0.0', chainId: CHAIN_ID } as any,
    };
    const storage = fixtureStorage();
    await buildFixtureRecord(live.url, { name: 'capture-quiet-sub', version: '1.0.0', var: { n: { x: '1' } } }, storage);
    const built = await buildFixtureRecord(live.url, base('capture-quiet'), storage);
    const sources = await fixtureSources(live.url, storage);
    const head = await clients.pub.getBlockNumber();
    const nonce = await clients.pub.getTransactionCount({ address: clients.wallet.account.address });
    const put = jest.spyOn(storage.loader, 'put');
    const publish = jest.spyOn(storage.registry, 'publish');
    const account = jest.spyOn(viemAccounts, 'privateKeyToAccount');
    fork = await forkAt(live.url, { chainId: CHAIN_ID, block: head });

    const capture = await captureBuild({
      record: built.record,
      def: new ChainDefinition(next),
      chainId: CHAIN_ID,
      fork,
      storage: sources.storage,
      getArtifact: (n) => sources.artifact(n, 'cannonfile.toml'),
      defaultSigner: SAFE,
    });

    expect(capture.txs.map((t) => t.step)).toEqual(['invoke.setValue']);
    expect(Object.keys(capture.state)).toContain('clone.sub');
    expect(put).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();
    expect(await clients.pub.getBlockNumber()).toBe(head);
    expect(await clients.pub.getTransactionCount({ address: clients.wallet.account.address })).toBe(nonce);
  }, 120_000);
});
