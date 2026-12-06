import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import { DeploymentInfo, RawChainDefinition } from '@usecannon/builder';
import { CannonRpcNode, runRpc } from '../../rpc';
import commandsConfig from '../config';
import fixture from './__fixtures__/PlanFixture.json';
import { spawnAnvil } from './__fixtures__/anvil';
import { buildFixtureRecord, FIXTURE_ACCOUNT, fixtureClients, fixtureSources, fixtureStorage } from './__fixtures__/record';
import { plan, PlanOptions } from './index';
import { SAFE_OWNERS, deploySafe, installSafe141, signSafeTx } from './__fixtures__/safe';
import { toSafeTx } from './safe/batch';
import { safeTxHashes } from './safe/hash';
import { exitCodeOf } from './rows';
import { toMarkdown } from './report';

const CHAIN_ID = 13370;
const OWNER = viem.getAddress('0x0000000000000000000000000000000000000b0b');
const abi = fixture.abi as viem.Abi;

const def = (name: string, extra: Partial<RawChainDefinition> = {}): RawChainDefinition => ({
  name,
  version: '1.0.0',
  deploy: { fixture: { artifact: 'PlanFixture', args: [OWNER] } },
  invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
  ...extra,
});

describe('plan() orchestration', () => {
  let node: CannonRpcNode;
  let url: string;
  let tmp: string;

  const options = (over: Partial<PlanOptions> = {}): PlanOptions => ({
    packageRef: 'unused:1.0.0',
    bytecode: true,
    ...over,
  });

  beforeAll(async () => {
    node = await runRpc({ port: 0, chainId: CHAIN_ID });
    url = node.host;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-plan-'));
  }, 60000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    // a fork started through `runRpc` stops this node: nothing to wait for then
    if (!node || node.exitCode !== null || node.signalCode !== null) return;
    const exited = new Promise((resolve) => node.once('exit', resolve));
    node.kill('SIGTERM');
    await exited;
  });

  it('an untouched record: exit 0, no pending without a cannonfile', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-untouched'), storage);
    const report = await plan(options({ packageRef: 'plan-untouched:1.0.0' }), await fixtureSources(url, storage));

    expect(exitCodeOf(report)).toBe(0);
    expect(report.pending).toEqual([]);
    expect(report.steps.map((s) => [s.step, s.status])).toEqual([
      ['deploy.fixture', 'in-sync'],
      ['invoke.setValue', 'in-sync'],
    ]);
    expect(report.chainId).toBe(CHAIN_ID);
  });

  it('a removed step whose effect is live: drift, explained, conflicting orphan, exit 2', async () => {
    const raw = def('plan-orphan', {
      invoke: {
        setDelayInit: { target: ['fixture'], func: 'setDelay', args: ['0'] },
        setDelayTuned: { target: ['fixture'], func: 'setDelay', args: ['7'], depends: ['invoke.setDelayInit'] },
        setValue: { target: ['fixture'], func: 'setValue', args: ['42'] },
      },
    });
    const storage = fixtureStorage();
    const b = await buildFixtureRecord(url, raw, storage);
    const record: DeploymentInfo = JSON.parse(JSON.stringify(b.record));
    delete (record.def as any).invoke.setDelayTuned; // the state keeps the step: it is now an orphan
    const recordUrl = await storage.loader.put(record);

    const { chain, pub, wallet } = fixtureClients(url, CHAIN_ID);
    const hash = await wallet.writeContract({
      address: b.addresses.fixture,
      abi,
      functionName: 'setValue',
      args: [99n],
      chain,
    });
    await pub.waitForTransactionReceipt({ hash });

    const report = await plan(options({ packageRef: recordUrl! }), await fixtureSources(url, storage));
    const row = (step: string) => report.steps.find((s) => s.step === step);

    expect(row('invoke.setValue')?.status).toBe('drift');
    expect(row('invoke.setDelayInit')).toMatchObject({ status: 'drift', explainedBy: 'invoke.setDelayTuned' });
    expect(row('invoke.setDelayTuned')).toMatchObject({ status: 'orphan', orphan: { conflicting: true } });
    expect(exitCodeOf(report)).toBe(2);
  });

  it('--block pins the checks: a change made after that block is not seen', async () => {
    const storage = fixtureStorage();
    const b = await buildFixtureRecord(url, def('plan-block'), storage);
    const { chain, pub, wallet } = fixtureClients(url, CHAIN_ID);
    const before = await pub.getBlockNumber();
    const hash = await wallet.writeContract({
      address: b.addresses.fixture,
      abi,
      functionName: 'setValue',
      args: [99n],
      chain,
    });
    await pub.waitForTransactionReceipt({ hash });

    const pinned = await plan(
      options({ packageRef: 'plan-block:1.0.0' }),
      await fixtureSources(url, storage, { block: before })
    );
    expect(exitCodeOf(pinned)).toBe(0);
    expect(pinned.block).toBe(before.toString());

    const latest = await plan(options({ packageRef: 'plan-block:1.0.0' }), await fixtureSources(url, storage));
    expect(exitCodeOf(latest)).toBe(2);
    expect(BigInt(latest.block)).toBeGreaterThan(before);
  });

  it('--cannonfile: a step the file adds is pending "added", exit 2', async () => {
    const storage = fixtureStorage();
    const raw = def('plan-pending');
    await buildFixtureRecord(url, raw, storage);
    const file = path.join(tmp, 'cannonfile.toml');
    await fs.writeFile(
      file,
      [
        'name = "plan-pending"',
        'version = "1.0.0"',
        '[deploy.fixture]',
        'artifact = "PlanFixture"',
        `args = ["${OWNER}"]`,
        '[invoke.setValue]',
        'target = ["fixture"]',
        'func = "setValue"',
        'args = ["42"]',
        '[invoke.setLimit]',
        'target = ["fixture"]',
        'func = "setLimit"',
        'args = ["7", "5"]',
        '',
      ].join('\n')
    );

    const report = await plan(
      options({ packageRef: 'plan-pending:1.0.0', cannonfile: file }),
      await fixtureSources(url, storage)
    );

    expect(report.pending).toEqual([{ step: 'invoke.setLimit', change: 'added' }]);
    expect(exitCodeOf(report)).toBe(2);
  });

  it('--chain-id other than the chain of the RPC: refused before the registry is asked', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-chain-flag'), storage);
    const getUrl = jest.spyOn(storage.registry, 'getUrl');
    await expect(
      plan(options({ packageRef: 'plan-chain-flag:1.0.0', chainId: 1 }), await fixtureSources(url, storage))
    ).rejects.toThrow(`the RPC at the given URL is chain ${CHAIN_ID}, but --chain-id is 1`);
    expect(getUrl).not.toHaveBeenCalled();
  });

  it('an ipfs:// record of another chain than the RPC: refused', async () => {
    const storage = fixtureStorage();
    const b = await buildFixtureRecord(url, def('plan-chain-record'), storage);
    const sources = await fixtureSources(url, storage);
    // the seam lets the chain be another one: the reader is the same, its chain id says 1
    await expect(
      plan(options({ packageRef: b.url }), { ...sources, chain: { ...sources.chain, chainId: 1 } })
    ).rejects.toThrow(`the RPC at the given URL is chain 1, but the package is deployed on chain ${CHAIN_ID}`);
  });

  it('reads the chain through its sources only: plan() creates no viem client of its own', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-one-client'), storage);
    const sources = await fixtureSources(url, storage);
    const created = jest.spyOn(viem, 'createPublicClient');
    await plan(options({ packageRef: 'plan-one-client:1.0.0' }), sources);
    expect(created).not.toHaveBeenCalled();
  });

  it('--cannonfile: a pull step reads the registry of the sources, the one the record came from', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-pull-src'), storage);
    await buildFixtureRecord(
      url,
      { name: 'plan-pull', version: '1.0.0', pull: { p: { source: 'plan-pull-src:1.0.0' } } },
      storage
    );
    const file = path.join(tmp, 'pull.toml');
    await fs.writeFile(
      file,
      ['name = "plan-pull"', 'version = "1.0.0"', '[pull.p]', 'source = "plan-pull-src:1.0.0"', ''].join('\n')
    );

    const report = await plan(
      options({ packageRef: 'plan-pull:1.0.0', cannonfile: file }),
      await fixtureSources(url, storage)
    );
    expect(report.pending).toEqual([]);
  });

  it('rows of a hints enumeration follow the walk rows and every order is its index', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-enum'), storage);
    const hints = path.join(tmp, 'hints.cjs');
    await fs.writeFile(
      hints,
      `module.exports = { enumerations: [
        async ({ results, read }) => {
          const value = await read(results[0].target.address, 'function getValue() view returns (uint256)', []);
          return [{ pkg: 'root', step: 'enum.seen:' + results.length + ':' + value, kind: 'enum', status: 'unchecked' }];
        },
        async () => [{ pkg: 'root', step: 'enum.second', kind: 'enum', status: 'unchecked' }],
      ] };`
    );

    const report = await plan(options({ packageRef: 'plan-enum:1.0.0', hints }), await fixtureSources(url, storage));

    expect(report.steps.map((s) => s.step)).toEqual(['deploy.fixture', 'invoke.setValue', 'enum.seen:2:42', 'enum.second']);
    expect(report.steps.map((s) => s.order)).toEqual([0, 1, 2, 3]);
  });

  it('enumerations see the walk rows already linked: the (enumeration) row of a list is among them', async () => {
    const storage = fixtureStorage();
    const member = '0x00000000000000000000000000000000000a11ce';
    await buildFixtureRecord(
      url,
      def('plan-enum-linked', {
        invoke: {
          setValue: { target: ['fixture'], func: 'setValue', args: ['42'] },
          allowA: { target: ['fixture'], func: 'addToAllowlist', args: [member] },
        },
      }),
      storage
    );
    const hints = path.join(tmp, 'hints-enum-linked.cjs');
    await fs.writeFile(
      hints,
      `module.exports = { enumerations: [
        async ({ results }) => [{ pkg: 'root', step: 'enum.' + results.map((r) => r.step + '=' + r.status).join(','), status: 'unchecked' }],
      ] };`
    );

    const report = await plan(options({ packageRef: 'plan-enum-linked:1.0.0', hints }), await fixtureSources(url, storage));

    expect(report.steps.map((s) => s.step).find((n) => n.startsWith('enum.'))).toBe(
      'enum.deploy.fixture=in-sync,invoke.allowA=in-sync,invoke.setValue=in-sync,(enumeration)=in-sync'
    );
  });

  it('the RPC fails on the transport after the chain check: the report stands, its summary counts it, exit 1', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-rpc-down'), storage);
    const sources = await fixtureSources(url, storage);
    const down = () => Promise.reject(new viem.HttpRequestError({ url, status: 503 }));
    const report = await plan(options({ packageRef: 'plan-rpc-down:1.0.0' }), {
      ...sources,
      chain: {
        chainId: sources.chain.chainId,
        blockNumber: sources.chain.blockNumber,
        call: down,
        getCode: down,
        getTransaction: down,
      },
    });

    expect(report.steps.map((s) => [s.step, s.status])).toEqual([
      ['deploy.fixture', 'error'],
      ['invoke.setValue', 'error'],
    ]);
    expect(report.summary['rpc:transport-error']).toBeGreaterThanOrEqual(2);
    expect(exitCodeOf(report)).toBe(1);
  });

  it('a transport failure inside the read of a hints enumeration is counted: exit 1, the walk rows stand', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-enum-down'), storage);
    const hints = path.join(tmp, 'hints-enum-down.cjs');
    await fs.writeFile(
      hints,
      `module.exports = { enumerations: [
        async ({ results, read }) => read(results[0].target.address, 'function absent() view returns (uint256)', []),
      ] };`
    );
    const sources = await fixtureSources(url, storage);
    const { chain } = sources;
    const report = await plan(options({ packageRef: 'plan-enum-down:1.0.0', hints }), {
      ...sources,
      chain: {
        chainId: chain.chainId,
        blockNumber: chain.blockNumber,
        getCode: (a) => chain.getCode(a),
        getTransaction: (h) => chain.getTransaction(h),
        call: (a, fn, args) =>
          fn.name === 'absent' ? Promise.reject(new viem.HttpRequestError({ url, status: 503 })) : chain.call(a, fn, args),
      },
    });

    expect(report.steps.slice(0, 2).map((s) => [s.step, s.status])).toEqual([
      ['deploy.fixture', 'in-sync'],
      ['invoke.setValue', 'in-sync'],
    ]);
    expect(report.summary['rpc:transport-error']).toBe(1);
    expect(exitCodeOf(report)).toBe(1);
  });

  it('a failing enumeration is one error row; the other enumerations and the report stand', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-enum-fail'), storage);
    const hints = path.join(tmp, 'hints-enum-fail.cjs');
    await fs.writeFile(
      hints,
      `module.exports = { enumerations: [
        async () => { throw new Error('rate limited'); },
        async () => 'not rows',
        async () => [null],
        async () => [{ pkg: 'root', step: 'enum.good', kind: 'enum', status: 'unchecked' }],
      ] };`
    );

    const report = await plan(options({ packageRef: 'plan-enum-fail:1.0.0', hints }), await fixtureSources(url, storage));

    expect(report.steps.slice(2)).toEqual([
      {
        pkg: 'plan-enum-fail:1.0.0@main',
        step: '(enumeration 0)',
        kind: 'enumeration',
        status: 'error',
        order: 2,
        detail: 'rate limited',
      },
      {
        pkg: 'plan-enum-fail:1.0.0@main',
        step: '(enumeration 1)',
        kind: 'enumeration',
        status: 'error',
        order: 3,
        detail: 'an enumeration must return an array of rows',
      },
      {
        pkg: 'plan-enum-fail:1.0.0@main',
        step: '(enumeration 2)',
        kind: 'enumeration',
        status: 'error',
        order: 4,
        detail: 'row 0 is not a report row: not an object',
      },
      { pkg: 'root', step: 'enum.good', kind: 'enumeration', status: 'unchecked', order: 5 },
    ]);
    expect(report.steps.slice(0, 2).map((s) => [s.step, s.status])).toEqual([
      ['deploy.fixture', 'in-sync'],
      ['invoke.setValue', 'in-sync'],
    ]);
    expect(exitCodeOf(report)).toBe(0);
  });

  it('--no-bytecode drops the bytecode row', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-flags'), storage);
    const report = await plan(
      options({ packageRef: 'plan-flags:1.0.0', bytecode: false }),
      await fixtureSources(url, storage)
    );
    expect(report.steps.map((s) => s.step)).toEqual(['invoke.setValue']);
  });

  it('--depth limits how far into cloned packages the walk goes', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-depth-child'), storage);
    await buildFixtureRecord(
      url,
      {
        name: 'plan-depth',
        version: '1.0.0',
        clone: { x: { source: 'plan-depth-child:1.0.0', target: 'plan-depth-cloned:1.0.0' } },
      },
      storage
    );

    const rows = async (depth?: number) =>
      (await plan(options({ packageRef: 'plan-depth:1.0.0', depth }), await fixtureSources(url, storage))).steps.map((s) => [
        s.pkg,
        s.step,
        s.status,
      ]);

    // the parent declares no step but the clone: every checked row comes from the cloned package
    expect(await rows()).toEqual([
      ['plan-depth:1.0.0@main.x', 'deploy.fixture', 'in-sync'],
      ['plan-depth:1.0.0@main.x', 'invoke.setValue', 'in-sync'],
    ]);
    expect(await rows(0)).toEqual([['plan-depth:1.0.0@main', 'clone.x', 'unchecked']]);
  });

  it('a parent step that overwrites a slot its clone set: the clone row is superseded, exit 0', async () => {
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-supersede-child'), storage);
    const b = await buildFixtureRecord(
      url,
      {
        name: 'plan-supersede',
        version: '1.0.0',
        clone: { x: { source: 'plan-supersede-child:1.0.0', target: 'plan-supersede-cloned:1.0.0' } },
        // targets the cloned contract, so it sorts after the clone, as build() runs it
        invoke: { setAgain: { target: ['x.fixture'], func: 'setValue', args: ['43'] } },
      },
      storage
    );
    const statuses = (r: Awaited<ReturnType<typeof plan>>) => r.steps.map((s) => [s.pkg, s.step, s.status]);

    const run = await plan(options({ packageRef: 'plan-supersede:1.0.0' }), await fixtureSources(url, storage));
    expect(statuses(run)).toEqual([
      ['plan-supersede:1.0.0@main.x', 'deploy.fixture', 'in-sync'],
      ['plan-supersede:1.0.0@main.x', 'invoke.setValue', 'superseded'],
      ['plan-supersede:1.0.0@main', 'invoke.setAgain', 'in-sync'],
    ]);
    expect(exitCodeOf(run)).toBe(0);

    // a third value on the chain: the parent's row judges and is drift, the clone's stays superseded
    const cloned = (b.record.state['clone.x'].artifacts as any).imports.x.contracts.fixture.address;
    const { chain, pub, wallet } = fixtureClients(url, CHAIN_ID);
    const hash = await wallet.writeContract({ address: cloned, abi, functionName: 'setValue', args: [99n], chain });
    await pub.waitForTransactionReceipt({ hash });
    const after = await plan(options({ packageRef: 'plan-supersede:1.0.0' }), await fixtureSources(url, storage));
    expect(statuses(after)).toEqual([
      ['plan-supersede:1.0.0@main.x', 'deploy.fixture', 'in-sync'],
      ['plan-supersede:1.0.0@main.x', 'invoke.setValue', 'superseded'],
      ['plan-supersede:1.0.0@main', 'invoke.setAgain', 'drift'],
    ]);
    expect(exitCodeOf(after)).toBe(2);
  });

  describe('--safe flags', () => {
    const safeAddr = viem.getAddress('0x41675C099F32341bf84BFc5382aF534df5C7461a');
    const cannonfileOf = async (name: string) => {
      const file = path.join(tmp, `${name}.toml`);
      await fs.writeFile(
        file,
        [
          `name = "${name}"`,
          'version = "1.0.0"',
          '[deploy.fixture]',
          'artifact = "PlanFixture"',
          `args = ["${OWNER}"]`,
          '[invoke.setValue]',
          'target = ["fixture"]',
          'func = "setValue"',
          'args = ["42"]',
          '',
        ].join('\n')
      );
      return file;
    };

    it('--safe needs a record and a cannonfile', async () => {
      const storage = fixtureStorage();
      await buildFixtureRecord(url, def('plan-safe-needs'), storage);
      const sources = await fixtureSources(url, storage);
      const file = await cannonfileOf('plan-safe-needs');
      const fork = jest.spyOn(sources, 'fork');

      // a cannonfile run without a record
      await expect(plan(options({ packageRef: file, safe: safeAddr }), sources)).rejects.toThrow(
        /^--safe needs a package record and --cannonfile: .*plan-safe-needs\.toml is a cannonfile run without a record/
      );
      // a record without --cannonfile
      await expect(plan(options({ packageRef: 'plan-safe-needs:1.0.0', safe: safeAddr }), sources)).rejects.toThrow(
        '--safe needs --cannonfile: the batches are the steps the cannonfile adds to the record'
      );
      expect(fork).not.toHaveBeenCalled();
    });

    it('--safe-nonce, --safe-signatures and --safe-multisend need --safe', async () => {
      const storage = fixtureStorage();
      await buildFixtureRecord(url, def('plan-safe-stray'), storage);
      const sources = await fixtureSources(url, storage);
      const ref = 'plan-safe-stray:1.0.0';
      await expect(plan(options({ packageRef: ref, safeNonce: 0n }), sources)).rejects.toThrow(
        new Error('--safe-nonce needs --safe')
      );
      await expect(plan(options({ packageRef: ref, safeSignatures: 'sigs.json' }), sources)).rejects.toThrow(
        new Error('--safe-signatures needs --safe')
      );
      await expect(plan(options({ packageRef: ref, safeMultisend: safeAddr }), sources)).rejects.toThrow(
        new Error('--safe-multisend needs --safe')
      );
      await expect(plan(options({ packageRef: ref, safeNonce: 1n, safeMultisend: safeAddr }), sources)).rejects.toThrow(
        new Error('--safe-nonce, --safe-multisend need --safe')
      );
    });

    it('--safe on an address that is not a Safe is refused before the fork', async () => {
      const storage = fixtureStorage();
      await buildFixtureRecord(url, def('plan-safe-eoa'), storage);
      const sources = await fixtureSources(url, storage);
      const file = await cannonfileOf('plan-safe-eoa');
      const fork = jest.spyOn(sources, 'fork');
      const eoa = FIXTURE_ACCOUNT.address;
      await expect(
        plan(options({ packageRef: 'plan-safe-eoa:1.0.0', cannonfile: file, safe: eoa }), sources)
      ).rejects.toThrow(`--safe ${eoa} is not a Safe at block ${sources.chain.blockNumber}`);
      expect(fork).not.toHaveBeenCalled();
    });
  });

  it('is read-only: no wallet client, no account from a key, and the command has no key option', async () => {
    const wallet = jest.spyOn(viem, 'createWalletClient');
    const account = jest.spyOn(viemAccounts, 'privateKeyToAccount');
    const storage = fixtureStorage();
    await buildFixtureRecord(url, def('plan-readonly'), storage);
    wallet.mockClear();
    account.mockClear();

    await plan(options({ packageRef: 'plan-readonly:1.0.0' }), await fixtureSources(url, storage));
    expect(wallet).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();

    // the cannonfile (pending runtime) and hints (their reads) paths create no signer either
    await buildFixtureRecord(url, def('plan-readonly-file'), storage);
    const file = path.join(tmp, 'readonly.toml');
    await fs.writeFile(
      file,
      [
        'name = "plan-readonly-file"',
        'version = "1.0.0"',
        '[deploy.fixture]',
        'artifact = "PlanFixture"',
        `args = ["${OWNER}"]`,
        '[invoke.setValue]',
        'target = ["fixture"]',
        'func = "setValue"',
        'args = ["43"]',
        '',
      ].join('\n')
    );
    const hints = path.join(tmp, 'readonly-hints.cjs');
    await fs.writeFile(
      hints,
      `module.exports = {
        checks: { setValue: async ({ read, address }) => { await read(address, 'getValue() view returns (uint256)', []); return null; } },
        enumerations: [async ({ results, read }) => { await read(results[0].target.address, 'getValue() view returns (uint256)', []); return []; }],
      };`
    );
    wallet.mockClear();
    account.mockClear();
    const run = await plan(
      options({ packageRef: 'plan-readonly-file:1.0.0', cannonfile: file, hints }),
      await fixtureSources(url, storage)
    );
    expect(run.pending).toEqual([{ step: 'invoke.setValue', change: 'changed' }]);
    expect(wallet).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();
    const flags = (commandsConfig.plan.options ?? []).map((o) => o.flags);
    expect(flags.length).toBeGreaterThan(5);
    expect(flags).toEqual(
      expect.arrayContaining([
        '--safe <address>',
        '--safe-nonce <n>',
        '--safe-signatures <file>',
        '--safe-multisend <address>',
      ])
    );
    expect(flags.filter((f) => /key|signer|sender/i.test(f))).toEqual([]);
  });
});

describe('plan() on a Safe of the chain', () => {
  let tmp: string;
  const options = (over: Partial<PlanOptions> = {}): PlanOptions => ({
    packageRef: 'unused:1.0.0',
    bytecode: true,
    ...over,
  });

  const MULTISEND = viem.getAddress('0x9641d764fc13c8B624c04430C7356C1C7C8102e2');
  const owners = SAFE_OWNERS.slice(0, 3);
  let safe: viem.Address;
  let n = 0;
  // its own node, outside `runRpc`: the fork of a run starts through `runRpc`, which stops the node it started before
  let live: { url: string; stop(): Promise<void> };
  let lurl: string;

  afterAll(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    await live?.stop();
  }, 60_000);

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-plan-safe-'));
    live = await spawnAnvil({ chainId: CHAIN_ID });
    lurl = live.url;
    await installSafe141(lurl);
    safe = await deploySafe(lurl, { owners: owners.map((o) => o.address), threshold: 2, saltNonce: 24n });
  }, 60_000);

  // each test builds its own record at its own CREATE2 address: the chain is shared
  const setup = async () => {
    const name = `plan-safe-run-${n++}`;
    const raw = def(name, {
      deploy: { fixture: { artifact: 'PlanFixture', args: [OWNER], create2: true, salt: name } },
    });
    const storage = fixtureStorage();
    const built = await buildFixtureRecord(lurl, raw, storage);
    const file = path.join(tmp, `${name}.toml`);
    await fs.writeFile(
      file,
      [
        `name = "${name}"`,
        'version = "1.0.0"',
        '[deploy.fixture]',
        'artifact = "PlanFixture"',
        `args = ["${OWNER}"]`,
        'create2 = true',
        `salt = "${name}"`,
        '[invoke.setValue]',
        'target = ["fixture"]',
        'func = "setValue"',
        'args = ["42"]',
        '[invoke.setLimit]',
        'target = ["fixture"]',
        'func = "setLimit"',
        'args = ["7", "5"]',
        '[invoke.setDelay]',
        'target = ["fixture"]',
        'func = "setDelay"',
        'args = ["9"]',
        'depends = ["invoke.setLimit"]',
        '',
      ].join('\n')
    );
    return { name, storage, file, fixtureAddress: built.addresses.fixture };
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const calldata = (functionName: string, args: unknown[]) => viem.encodeFunctionData({ abi, functionName, args } as never);

  it('builds the batch of the cannonfile steps: nonce, calls, hashes, and the signatures of the file', async () => {
    const { name, storage, file, fixtureAddress } = await setup();
    const calls = [
      { step: 'invoke.setLimit', from: safe, to: fixtureAddress, value: 0n, data: calldata('setLimit', [7n, 5n]) },
      { step: 'invoke.setDelay', from: safe, to: fixtureAddress, value: 0n, data: calldata('setDelay', [9n]) },
    ];
    const tx = toSafeTx(calls, MULTISEND, 4n);
    const hash = safeTxHashes({ chainId: CHAIN_ID, safe, tx }).safeTxHash;
    const sigs = await Promise.all(owners.slice(0, 2).map((o) => signSafeTx(o, { chainId: CHAIN_ID, safe, tx })));
    const sigFile = path.join(tmp, `${name}-sigs.json`);
    // the key in upper case: the plan matches hashes by lower case
    await fs.writeFile(sigFile, JSON.stringify({ [hash.toUpperCase().replace('0X', '0x')]: sigs }));

    const sources = await fixtureSources(lurl, storage);
    const report = await plan(
      options({
        packageRef: `${name}:1.0.0`,
        cannonfile: file,
        safe,
        safeNonce: 4n,
        safeSignatures: sigFile,
      }),
      sources
    );

    expect(report.pending).toEqual([
      { step: 'invoke.setLimit', change: 'added' },
      { step: 'invoke.setDelay', change: 'added' },
    ]);
    expect(report.safe?.errors).toEqual([]);
    expect(report.safe?.safes).toEqual([
      {
        address: safe,
        version: '1.4.1',
        threshold: 2,
        owners: owners.map((o) => o.address),
        nonce: '0',
        multiSend: MULTISEND,
      },
    ]);
    expect(report.safe?.stages).toHaveLength(1);
    const [b] = report.safe?.stages as any[];
    expect(b.kind).toBe('batch');
    expect(b.nonce).toBe('4');
    expect(b.safeTxHash).toBe(hash);
    expect(b.calls.map((c: any) => [c.step, c.to, c.func])).toEqual([
      ['invoke.setLimit', fixtureAddress, 'setLimit'],
      ['invoke.setDelay', fixtureAddress, 'setDelay'],
    ]);
    expect(b.confirmations).toBe(2);
    expect(b.signatures.map((x: any) => [x.signer, x.accepted])).toEqual(owners.slice(0, 2).map((o) => [o.address, true]));
    expect(report.summary).toEqual({
      'invoke:in-sync': 1,
      'deploy:in-sync': 1,
      'pending:added': 2,
      'safe:batch': 1,
    });
    expect(exitCodeOf(report)).toBe(2);
    expect(toMarkdown(report)).toContain('## Safe');
    // the same run without --safe has no safe section and the same rows
    const plain = await plan(options({ packageRef: `${name}:1.0.0`, cannonfile: file }), sources);
    expect('safe' in plain).toBe(false);
    expect(plain.steps).toEqual(report.steps);
  }, 120_000);

  it('--safe-nonce below the nonce of the Safe is refused before the fork; its own nonce is taken', async () => {
    const { name, storage, file } = await setup();
    const sources = await fixtureSources(lurl, storage);
    const fork = jest.spyOn(sources, 'fork');
    const low = await deploySafe(lurl, { owners: owners.map((o) => o.address), threshold: 1, saltNonce: 25n });
    // the nonce of a Safe is its storage slot 5
    await fixtureClients(lurl, CHAIN_ID).pub.request({
      method: 'anvil_setStorageAt',
      params: [low, viem.toHex(5, { size: 32 }), viem.toHex(3, { size: 32 })],
    } as never);
    const ref = { packageRef: `${name}:1.0.0`, cannonfile: file, safe: low };
    await expect(plan(options({ ...ref, safeNonce: 2n }), await fixtureSources(lurl, storage))).rejects.toThrow(
      `--safe-nonce 2 is below the nonce 3 of Safe ${low} at block`
    );
    expect(fork).not.toHaveBeenCalled();
    const ok = await plan(options({ ...ref, safeNonce: 3n }), await fixtureSources(lurl, storage));
    expect((ok.safe?.stages[0] as any).nonce).toBe('3');
    const chainNonce = await plan(options(ref), await fixtureSources(lurl, storage));
    expect((chainNonce.safe?.stages[0] as any).nonce).toBe('3');
    expect(chainNonce.safe?.safes[0].nonce).toBe('3');
  }, 120_000);

  it('a signature file that is not valid fails before the fork; --safe-multisend without code is a Safe error, exit 1', async () => {
    const { name, storage, file } = await setup();
    const sources = await fixtureSources(lurl, storage);
    const fork = jest.spyOn(sources, 'fork');
    const bad = path.join(tmp, `${name}-bad.json`);
    await fs.writeFile(bad, 'not json');
    const ref = { packageRef: `${name}:1.0.0`, cannonfile: file, safe };
    await expect(plan(options({ ...ref, safeSignatures: bad }), sources)).rejects.toThrow(`${bad}: not a JSON file`);
    expect(fork).not.toHaveBeenCalled();

    const none = viem.getAddress('0x000000000000000000000000000000000000dead');
    const report = await plan(options({ ...ref, safeMultisend: none }), await fixtureSources(lurl, storage));
    expect(report.safe?.errors.length).toBeGreaterThan(0);
    expect(report.safe?.errors[0].detail).toContain(none);
    expect(report.safe?.stages).toEqual([]);
    expect(exitCodeOf(report)).toBe(1);
    expect(report.summary['safe:error']).toBe(report.safe?.errors.length);
  }, 120_000);

  it('the transport failures of the fork are counted: exit 1', async () => {
    const { name, storage, file } = await setup();
    const sources = await fixtureSources(lurl, storage);
    const real = sources.fork;
    sources.fork = async () => {
      const fork = await real();
      jest.spyOn(fork, 'transportFailures').mockReturnValue(2);
      return fork;
    };
    const report = await plan(options({ packageRef: `${name}:1.0.0`, cannonfile: file, safe }), sources);
    expect(report.summary['rpc:transport-error']).toBe(2);
    expect(exitCodeOf(report)).toBe(1);
  }, 120_000);

  it('the fork is closed when the run throws after it started', async () => {
    const { name, storage, file } = await setup();
    const sources = await fixtureSources(lurl, storage);
    const real = sources.fork;
    const closes: jest.SpyInstance[] = [];
    let forked = false;
    sources.fork = async () => {
      const fork = await real();
      closes.push(jest.spyOn(fork, 'close'));
      forked = true;
      return fork;
    };
    // once the fork runs, every read of the live chain fails on the transport: planSafe throws it
    const chain = sources.chain;
    sources.chain = {
      ...chain,
      call: (...args) => {
        if (!forked) return chain.call(...args);
        return Promise.reject(Object.assign(new Error('down'), { name: 'HttpRequestError' }));
      },
    };
    await expect(plan(options({ packageRef: `${name}:1.0.0`, cannonfile: file, safe }), sources)).rejects.toThrow('down');
    expect(closes).toHaveLength(1);
    expect(closes[0]).toHaveBeenCalledTimes(1);
  }, 120_000);

  it('the fork of the run is closed once', async () => {
    const { name, storage, file } = await setup();
    const sources = await fixtureSources(lurl, storage);
    const real = sources.fork;
    const closes: jest.SpyInstance[] = [];
    sources.fork = async () => {
      const fork = await real();
      closes.push(jest.spyOn(fork, 'close'));
      return fork;
    };
    const ref = { packageRef: `${name}:1.0.0`, cannonfile: file, safe };
    await plan(options(ref), sources);
    expect(closes).toHaveLength(1);
    expect(closes[0]).toHaveBeenCalledTimes(1);
  }, 120_000);
});
