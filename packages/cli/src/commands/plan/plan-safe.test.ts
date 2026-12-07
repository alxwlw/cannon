import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as viem from 'viem';
import { RawChainDefinition } from '@usecannon/builder';
import fixture from './__fixtures__/PlanFixture.json';
import { spawnAnvil } from './__fixtures__/anvil';
import { buildFixtureRecord, fixtureClients, fixtureSources, fixtureStorage } from './__fixtures__/record';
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
    // oxlint-disable-next-line no-unsafe-optional-chaining -- the `as` cast hid the optional chain from eslint; kept as is, to be fixed separately
    const [b] = report.safe?.stages as any[];
    expect(b.kind).toBe('batch');
    expect(b.nonce).toBe('4');
    expect(b.safeTxHash).toBe(hash);
    expect(b.calls.map((c: any) => [c.step, c.contract, c.to, c.func])).toEqual([
      ['invoke.setLimit', 'fixture', fixtureAddress, 'setLimit'],
      ['invoke.setDelay', 'fixture', fixtureAddress, 'setDelay'],
    ]);
    expect(toMarkdown(report)).toContain(`| invoke.setLimit | fixture (${fixtureAddress}) | setLimit("7", "5") | 0 |`);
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
    // oxlint-disable-next-line no-unsafe-optional-chaining -- the `as` cast hid the optional chain from eslint; kept as is, to be fixed separately
    expect((ok.safe?.stages[0] as any).nonce).toBe('3');
    const chainNonce = await plan(options(ref), await fixtureSources(lurl, storage));
    // oxlint-disable-next-line no-unsafe-optional-chaining -- the `as` cast hid the optional chain from eslint; kept as is, to be fixed separately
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
    expect(report.safe?.errors[0].step).toBe('invoke.setLimit, invoke.setDelay');
    expect(report.safe?.errors[0].detail).toContain(none);
    expect(report.safe?.stages).toEqual([]);
    expect(report.safe?.safes[0].multiSend).toBeNull();
    expect(report.safe?.safes[0].multiSendUnresolved).toBe(true);
    const md = toMarkdown(report);
    expect(md).toContain('- MultiSendCallOnly: not resolved, see the errors above');
    expect(md).not.toContain('MultiSendCallOnly: not needed');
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
