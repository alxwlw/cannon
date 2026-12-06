import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import toml from '@iarna/toml';
import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import { RawChainDefinition } from '@usecannon/builder';
import { spawnAnvil } from './__fixtures__/anvil';
import fixture from './__fixtures__/PlanFixture.json';
import { buildFixtureRecord, FIXTURE_ACCOUNT, fixtureClients, fixtureSources, fixtureStorage } from './__fixtures__/record';
import { Fork, forkAt } from './fork';
import { plan, PlanOptions } from './index';
import { toJson } from './report';
import { exitCodeOf } from './rows';
import { PlanSources } from './sources';
import { PlanReport } from './types';

// not 13370, the chain id `runRpc` falls back to: a run that dropped the chain id of the live chain would show it
const CHAIN_ID = 4242;
const OWNER = viem.getAddress('0x0000000000000000000000000000000000000b0b');
const NOMINEE = viem.getAddress('0x00000000000000000000000000000000000a11ce');
const abi = fixture.abi as viem.Abi;

// each package deploys at its own CREATE2 address (the salt is its name): the live chain is shared by the tests
const fixtureDeploy = (salt: string) => ({ artifact: 'PlanFixture', args: [OWNER], create2: true, salt });

const rows = (r: PlanReport) => r.steps.map(({ step, status, target }) => ({ step, status, target }));
const verdicts = (r: PlanReport) => r.steps.map(({ step, status, detail }) => ({ step, status, detail }));

describe('plan() of a cannonfile, without a record', () => {
  const KEY = 'CANNON_PRIVATE_KEY';
  const savedKey = process.env[KEY];
  let live: { url: string; stop(): Promise<void> };
  let clients: ReturnType<typeof fixtureClients>;
  let tmp: string;
  // every fork a test started, closed after it whatever plan() did with it (close is safe to call twice)
  const forks: Fork[] = [];

  const options = (packageRef: string, over: Partial<PlanOptions> = {}): PlanOptions => ({
    packageRef,
    bytecode: true,
    ...over,
  });

  /** The cannonfile of a definition, written from the same object `buildFixtureRecord` builds. */
  const cannonfileOf = async (raw: RawChainDefinition) => {
    const file = path.join(tmp, `${raw.name}.toml`);
    await fs.writeFile(file, toml.stringify(raw as unknown as toml.JsonMap));
    return file;
  };

  /** Sources on the live chain, pinned to its head now: after the builds and the changes a test made to the chain. */
  const sourcesOf = async (storage = fixtureStorage()): Promise<PlanSources> => {
    const sources = await fixtureSources(live.url, storage);
    return {
      ...sources,
      async fork() {
        const fork = await sources.fork();
        forks.push(fork);
        return fork;
      },
    };
  };

  /** The value of `PlanFixture` changed on the live chain past Cannon, from the fixture account. */
  const setLiveValue = async (address: viem.Address, value: bigint) => {
    const hash = await clients.wallet.writeContract({
      address,
      abi,
      functionName: 'setValue',
      args: [value],
      chain: clients.chain,
    });
    await clients.pub.waitForTransactionReceipt({ hash });
  };

  beforeAll(async () => {
    live = await spawnAnvil({ chainId: CHAIN_ID });
    clients = fixtureClients(live.url, CHAIN_ID);
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-recordless-'));
  }, 60000);

  afterEach(async () => {
    jest.restoreAllMocks();
    if (savedKey === undefined) delete process.env[KEY];
    else process.env[KEY] = savedKey;
    for (const fork of forks.splice(0)) await fork.close();
  }, 60000);

  afterAll(async () => {
    try {
      await live?.stop();
    } finally {
      if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    }
  }, 60000);

  it('CREATE2 contracts get the same verdicts with and without a record', async () => {
    const raw: RawChainDefinition = {
      name: 'recordless-create2',
      version: '1.0.0',
      deploy: { fixture: fixtureDeploy('recordless-create2') },
      invoke: {
        setValue: { target: ['fixture'], func: 'setValue', args: ['42'] },
        nominateNewOwner: { target: ['fixture'], func: 'nominateNewOwner', args: [NOMINEE] },
      },
    };
    const storage = fixtureStorage();
    const built = await buildFixtureRecord(live.url, raw, storage);
    const file = await cannonfileOf(raw);
    // the run without a record reads a storage of its own: the record is in no storage it could read
    const both = async () => [
      await plan(options('recordless-create2:1.0.0'), await sourcesOf(storage)),
      await plan(options(file), await sourcesOf()),
    ];
    const target = { name: 'fixture', address: built.addresses.fixture };

    const [record, recordless] = await both();
    expect(rows(record)).toEqual([
      { step: 'deploy.fixture', status: 'in-sync', target },
      { step: 'invoke.nominateNewOwner', status: 'in-sync', target },
      { step: 'invoke.setValue', status: 'in-sync', target },
    ]);
    expect(rows(recordless)).toEqual(rows(record));
    expect([record.mode, recordless.mode]).toEqual(['record', 'recordless']);

    await setLiveValue(built.addresses.fixture, 7n);
    const [recordAfter, recordlessAfter] = await both();
    expect(rows(recordAfter)).toEqual([
      { step: 'deploy.fixture', status: 'in-sync', target },
      { step: 'invoke.nominateNewOwner', status: 'in-sync', target },
      { step: 'invoke.setValue', status: 'drift', target },
    ]);
    expect(rows(recordlessAfter)).toEqual(rows(recordAfter));
    expect([exitCodeOf(recordAfter), exitCodeOf(recordlessAfter)]).toEqual([2, 2]);
  }, 120000);

  it('a step whose argument comes from a fork event is unresolved, not drift', async () => {
    const raw: RawChainDefinition = {
      name: 'recordless-event',
      version: '1.0.0',
      deploy: { fixture: fixtureDeploy('recordless-event') },
      invoke: {
        setDelay: {
          target: ['fixture'],
          func: 'setDelay',
          args: ['0'],
          var: { delay: { event: 'DelaySet', arg: 0 } },
        },
        setValue: { target: ['fixture'], func: 'setValue', args: ['<%= settings.delay %>'] },
      },
    } as RawChainDefinition;
    const storage = fixtureStorage();
    const built = await buildFixtureRecord(live.url, raw, storage);
    const file = await cannonfileOf(raw);
    await setLiveValue(built.addresses.fixture, 7n);

    const record = await plan(options('recordless-event:1.0.0'), await sourcesOf(storage));
    const recordless = await plan(options(file), await sourcesOf());
    const status = (r: PlanReport, step: string) => r.steps.find((s) => s.step === step)?.status;

    expect(status(record, 'invoke.setValue')).toBe('drift');
    expect(recordless.steps.find((s) => s.step === 'invoke.setValue')).toMatchObject({
      status: 'unresolved',
      detail: 'depends on invoke.setDelay: reads an event emitted on the fork',
    });
    // the step that reads the event is itself checked, as with the record
    expect(status(record, 'invoke.setDelay')).toBe('in-sync');
    expect(status(recordless, 'invoke.setDelay')).toBe('in-sync');
    // a drift with the record, unresolved without one: the run without a record does not report the drift
    expect([exitCodeOf(record), exitCodeOf(recordless)]).toEqual([2, 0]);
  }, 120000);

  it('a contract without CREATE2 is unresolved without an anchor and checked with one', async () => {
    const raw: RawChainDefinition = {
      name: 'recordless-plain',
      version: '1.0.0',
      deploy: { plain: { artifact: 'PlanFixture', args: [OWNER] } },
      invoke: { setValue: { target: ['plain'], func: 'setValue', args: ['42'] } },
    };
    const storage = fixtureStorage();
    const built = await buildFixtureRecord(live.url, raw, storage);
    const file = await cannonfileOf(raw);
    const anchors = path.join(tmp, 'recordless-plain.anchors.json');
    await fs.writeFile(anchors, JSON.stringify({ 'contracts.plain': built.addresses.plain }));

    const bare = await plan(options(file), await sourcesOf());
    expect(verdicts(bare)).toEqual([
      { step: 'deploy.plain', status: 'unresolved', detail: 'not CREATE2 and no anchor for contracts.plain' },
      {
        step: 'invoke.setValue',
        status: 'unresolved',
        detail: 'depends on deploy.plain: not CREATE2 and no anchor for contracts.plain',
      },
    ]);
    expect(exitCodeOf(bare)).toBe(0);

    const record = await plan(options('recordless-plain:1.0.0'), await sourcesOf(storage));
    const anchored = await plan(options(file, { anchors }), await sourcesOf());
    const target = { name: 'plain', address: built.addresses.plain };
    expect(rows(record)).toEqual([
      { step: 'deploy.plain', status: 'in-sync', target },
      { step: 'invoke.setValue', status: 'in-sync', target },
    ]);
    expect(rows(anchored)).toEqual(rows(record));
  }, 120000);

  it('a step that reverts on the fork is unresolved, so is its dependent, and --hints apply', async () => {
    const deploy = { fixture: fixtureDeploy('recordless-revert') };
    // the CREATE2 contract is on the live chain, built by a package of its own: its bytecode row is in sync
    await buildFixtureRecord(live.url, { name: 'recordless-revert-live', version: '1.0.0', deploy }, fixtureStorage());
    const file = await cannonfileOf({
      name: 'recordless-revert',
      version: '1.0.0',
      deploy,
      invoke: {
        // setValue is not payable: with a value it reverts on the fork
        payValue: { target: ['fixture'], func: 'setValue', args: ['1'], value: '1' },
        afterPay: { target: ['fixture'], func: 'setLimit', args: ['7', '5'], depends: ['invoke.payValue'] },
        independent: { target: ['fixture'], func: 'setDelay', args: ['3'] },
      },
    } as RawChainDefinition);
    const hints = path.join(tmp, 'recordless-revert.hints.cjs');
    await fs.writeFile(hints, "module.exports = { skip: ['invoke.independent'] };\n");

    const report = await plan(options(file, { hints }), await sourcesOf());
    const row = (step: string) => report.steps.find((s) => s.step === step);

    expect(report.steps.map((s) => [s.step, s.status])).toEqual([
      ['deploy.fixture', 'in-sync'],
      ['invoke.independent', 'skipped'],
      ['invoke.payValue', 'unresolved'],
      ['invoke.afterPay', 'unresolved'],
    ]);
    const reverted = row('invoke.payValue')!.detail!;
    expect(reverted).toMatch(/^did not run on the fork: .*revert/i);
    expect(row('invoke.afterPay')?.detail).toBe(`depends on invoke.payValue: ${reverted}`);
    expect(exitCodeOf(report)).toBe(0);
  }, 60000);

  it('holds no key, sends nothing to the live chain and closes the fork', async () => {
    // a package the fork builds from scratch: its deploy and its invoke are transactions, on the fork only
    const file = await cannonfileOf({
      name: 'recordless-quiet',
      version: '1.0.0',
      deploy: { fixture: fixtureDeploy('recordless-quiet') },
      invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
    });
    const broken = await cannonfileOf({
      name: 'recordless-broken',
      version: '1.0.0',
      deploy: { fixture: { artifact: 'PlanFixture', args: ['<%= settings.nope %>'] } },
    });
    process.env[KEY] = `0x${'11'.repeat(32)}`;
    const account = jest.spyOn(viemAccounts, 'privateKeyToAccount');
    const head = await clients.pub.getBlockNumber();
    const nonce = await clients.pub.getTransactionCount({ address: FIXTURE_ACCOUNT.address });
    let closes = 0;
    const counted = (sources: PlanSources): PlanSources => ({
      ...sources,
      async fork() {
        const fork = await sources.fork();
        return {
          ...fork,
          close() {
            closes++;
            return fork.close();
          },
        };
      },
    });

    const report = await plan(options(file), counted(await sourcesOf()));
    // the fork built the package: its contract is at the CREATE2 address, which has no code on the live chain
    expect(report.steps.map((s) => [s.step, s.status])).toEqual([
      ['deploy.fixture', 'drift'],
      ['invoke.setValue', 'error'],
    ]);
    expect(closes).toBe(1);

    await expect(plan(options(broken), counted(await sourcesOf()))).rejects.toThrow(/settings\.nope in deploy\.fixture/);
    expect(closes).toBe(2);

    expect(account).not.toHaveBeenCalled();
    expect(await clients.pub.getBlockNumber()).toBe(head);
    expect(await clients.pub.getTransactionCount({ address: FIXTURE_ACCOUNT.address })).toBe(nonce);
  }, 120000);

  it('fork transport failures count toward exit 1', async () => {
    const raw: RawChainDefinition = {
      name: 'recordless-transport',
      version: '1.0.0',
      deploy: { fixture: fixtureDeploy('recordless-transport') },
      invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
    };
    await buildFixtureRecord(live.url, raw, fixtureStorage());
    const file = await cannonfileOf(raw);
    const sources = await sourcesOf();
    const { chain } = sources;
    // one read of the live chain fails on the transport too (the bytecode of the deploy): the summary is the sum
    const report = await plan(options(file), {
      ...sources,
      chain: {
        chainId: chain.chainId,
        blockNumber: chain.blockNumber,
        call: (a, fn, args) => chain.call(a, fn, args),
        getCode: () => Promise.reject(new viem.HttpRequestError({ url: live.url, status: 503 })),
        getTransaction: (h) => chain.getTransaction(h),
      },
      async fork() {
        return { ...(await sources.fork()), transportFailures: () => 2 };
      },
    });

    expect(report.steps.map((s) => [s.step, s.status])).toEqual([
      ['deploy.fixture', 'error'],
      ['invoke.setValue', 'in-sync'],
    ]);
    expect(report.summary['rpc:transport-error']).toBe(3);
    expect(exitCodeOf(report)).toBe(1);
  }, 60000);

  it('a fork that cannot start fails the run', async () => {
    // the live chain answers the reads of the run, the upstream of the fork refuses from the start: anvil exits, and
    // `runRpc` gives up when its start timeout (10 s) runs out
    const file = await cannonfileOf({
      name: 'recordless-nofork',
      version: '1.0.0',
      deploy: { fixture: fixtureDeploy('nofork') },
    });
    const sources = await sourcesOf();

    await expect(
      plan(options(file), {
        ...sources,
        fork: () => forkAt('http://127.0.0.1:1', { chainId: CHAIN_ID, block: sources.chain.blockNumber }),
      })
    ).rejects.toThrow('Timeout - Anvil failed to start');
  }, 60000);

  it('refuses what a cannonfile run cannot do, before the fork starts', async () => {
    const storage = fixtureStorage();
    const raw: RawChainDefinition = {
      name: 'recordless-refuse',
      version: '1.0.0',
      deploy: { fixture: fixtureDeploy('recordless-refuse') },
    };
    await buildFixtureRecord(live.url, raw, storage);
    const file = await cannonfileOf(raw);
    const anchors = path.join(tmp, 'recordless-refuse.anchors.json');
    await fs.writeFile(anchors, JSON.stringify({ 'contracts.fixture': OWNER }));
    const typo = path.join(tmp, 'recordless-refuse.typo.json');
    await fs.writeFile(typo, JSON.stringify({ 'contract.fixture': OWNER }));
    const sources = await sourcesOf(storage);
    const fork = jest.spyOn(sources, 'fork');
    const getUrl = jest.spyOn(storage.registry, 'getUrl');

    await expect(plan(options(file, { cannonfile: file }), sources)).rejects.toThrow(
      new Error(`--cannonfile compares a record with a cannonfile; ${file} is a cannonfile, there is no record`)
    );
    await expect(plan(options('recordless-refuse:1.0.0', { anchors }), sources)).rejects.toThrow(
      new Error('--anchors applies to a cannonfile run only')
    );
    await expect(plan(options(file, { chainId: 1 }), sources)).rejects.toThrow(
      new Error(`the RPC at the given URL is chain ${CHAIN_ID}, but --chain-id is 1`)
    );
    await expect(plan(options(file, { anchors: typo }), sources)).rejects.toThrow(
      new Error(`anchors ${typo}: contract.fixture: not a contracts.<Name> or imports.<label>…contracts.<Name> path`)
    );
    expect(fork).not.toHaveBeenCalled();
    expect(getUrl).not.toHaveBeenCalled();
  }, 60000);

  it('plan.json of a cannonfile run: the package of the cannonfile, mode recordless, no pending', async () => {
    const raw: RawChainDefinition = {
      name: 'recordless-json',
      version: '2.0.0',
      preset: 'blue',
      deploy: { fixture: fixtureDeploy('recordless-json') },
    };
    await buildFixtureRecord(live.url, raw, fixtureStorage());
    const file = await cannonfileOf(raw);

    const json = JSON.parse(toJson(await plan(options(file), await sourcesOf())));

    expect(json).toMatchObject({
      version: 1,
      package: 'recordless-json:2.0.0@blue',
      chainId: CHAIN_ID,
      mode: 'recordless',
      pending: [],
    });
    expect(json.steps.map((s: { step: string; status: string }) => [s.step, s.status])).toEqual([
      ['deploy.fixture', 'in-sync'],
    ]);
  }, 60000);
});
