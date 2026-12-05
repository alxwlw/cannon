import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import { RawChainDefinition } from '@usecannon/builder';
import { spawnAnvil } from './__fixtures__/anvil';
import fixture from './__fixtures__/PlanFixture.json';
import { buildFixtureRecord, fixtureClients, fixtureSources, fixtureStorage } from './__fixtures__/record';
import { forkAt, Fork } from './fork';
import { continueOnExisting, synthesizeRecord } from './synth';

// not 13370, the chain id `runRpc` falls back to: a synthesis that dropped the chain id would show it
const CHAIN_ID = 4242;
const OWNER = viem.getAddress('0x0000000000000000000000000000000000000b0b');

// each test deploys at its own CREATE2 address (the salt): the live chain is shared and a second deploy would collide
const FIXTURE_STEPS = (salt: string) => [
  '[deploy.fixture]',
  'artifact = "PlanFixture"',
  `args = ["${OWNER}"]`,
  'create2 = true',
  `salt = "${salt}"`,
  '[invoke.setValue]',
  'target = ["fixture"]',
  'func = "setValue"',
  'args = ["42"]',
];

const rawDef = (name: string): RawChainDefinition => ({
  name,
  version: '1.0.0',
  deploy: { fixture: { artifact: 'PlanFixture', args: [OWNER], create2: true, salt: name } },
  invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
});

// a package that completes on the fork, so a clone of it reaches the end of the step and its publish; it reports no
// artifact, so its misc is not the misc of the cannonfile that clones it
const childDef = (name: string): RawChainDefinition => ({ name, version: '1.0.0', var: { n: { x: '1' } } });

describe('synthesizeRecord', () => {
  const KEY = 'CANNON_PRIVATE_KEY';
  const savedKey = process.env[KEY];
  let live: { url: string; stop(): Promise<void> };
  let clients: ReturnType<typeof fixtureClients>;
  let tmp: string;
  let fork: Fork | undefined;

  const cannonfile = async (name: string, lines: string[]) => {
    const file = path.join(tmp, `${name}.toml`);
    await fs.writeFile(file, [`name = "${name}"`, 'version = "1.0.0"', ...lines, ''].join('\n'));
    return file;
  };

  const synth = async (file: string, storage = fixtureStorage()) => {
    const sources = await fixtureSources(live.url, storage);
    fork = await forkAt(live.url, { chainId: CHAIN_ID, block: sources.chain.blockNumber });
    return {
      sources,
      result: await synthesizeRecord({
        cannonfile: file,
        chainId: CHAIN_ID,
        fork,
        storage: sources.storage,
        getArtifact: (n) => sources.artifact(n, file),
      }),
    };
  };

  beforeAll(async () => {
    live = await spawnAnvil({ chainId: CHAIN_ID });
    clients = fixtureClients(live.url, CHAIN_ID);
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-synth-'));
  }, 60000);

  afterEach(async () => {
    jest.restoreAllMocks();
    if (savedKey === undefined) delete process.env[KEY];
    else process.env[KEY] = savedKey;
    await fork?.close();
    fork = undefined;
  }, 60000);

  afterAll(async () => {
    try {
      await live?.stop();
    } finally {
      if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    }
  }, 60000);

  it('a CREATE2 contract already on the chain keeps its live address', async () => {
    const storage = fixtureStorage();
    const built = await buildFixtureRecord(live.url, rawDef('synth-keep'), storage);
    const file = await cannonfile('synth-keep', FIXTURE_STEPS('synth-keep'));

    const { result } = await synth(file, storage);

    expect(result.record.state['deploy.fixture'].artifacts.contracts!.fixture.address).toBe(built.addresses.fixture);
    expect(Object.fromEntries(result.failed)).toEqual({});
    expect(result.record.status).toBe('complete');
    expect(result.record.chainId).toBe(CHAIN_ID);
    expect(result.record.def).toEqual(rawDef('synth-keep'));
    expect(result.packageRef).toBe('synth-keep:1.0.0@main');
  }, 60000);

  it('a step that does not run on the fork is failed, so are its dependents, and the build goes on', async () => {
    const file = await cannonfile('synth-failed', [
      ...FIXTURE_STEPS('synth-failed'),
      '[invoke.payFixture]',
      'target = ["fixture"]',
      'func = "setValue"',
      'args = ["1"]',
      'value = "1"',
      '[deploy.missing]',
      'artifact = "Missing"',
      '[invoke.useMissing]',
      'target = ["missing"]',
      'func = "setValue"',
      'args = ["1"]',
    ]);

    const { result } = await synth(file);

    expect(Array.from(result.failed.keys()).sort()).toEqual(['deploy.missing', 'invoke.payFixture', 'invoke.useMissing']);
    expect(result.failed.get('deploy.missing')).toContain('no fixture artifact Missing');
    expect(result.failed.get('invoke.useMissing')).toBe('dependency operation not completed: deploy.missing');
    expect(result.failed.get('invoke.payFixture')).toMatch(/revert/i);
    expect(result.record.state['invoke.setValue']).toBeDefined();
    expect(result.record.status).toBe('partial');
  }, 60000);

  it('writes nothing outside memory and sends nothing to the live chain', async () => {
    // the package of the cannonfile is on the live chain through a storage of its own, and the synthesis reads another:
    // its misc is then in no storage but the memory of the synthesis
    await buildFixtureRecord(live.url, rawDef('synth-quiet'), fixtureStorage());
    const storage = fixtureStorage();
    await buildFixtureRecord(live.url, childDef('synth-quiet-sub'), storage);
    const file = await cannonfile('synth-quiet', [
      ...FIXTURE_STEPS('synth-quiet'),
      '[clone.sub]',
      'source = "synth-quiet-sub:1.0.0"',
      'target = "synth-quiet-copy:1.0.0"',
      `chainId = ${CHAIN_ID}`,
    ]);
    process.env[KEY] = `0x${'11'.repeat(32)}`;
    const head = await clients.pub.getBlockNumber();
    const nonce = await clients.pub.getTransactionCount({ address: clients.wallet.account.address });
    const sources = await fixtureSources(live.url, storage);
    const put = jest.spyOn(storage.loader, 'put');
    const publish = jest.spyOn(storage.registry, 'publish');
    const account = jest.spyOn(viemAccounts, 'privateKeyToAccount');
    fork = await forkAt(live.url, { chainId: CHAIN_ID, block: head });

    const result = await synthesizeRecord({
      cannonfile: file,
      chainId: CHAIN_ID,
      fork,
      storage: sources.storage,
      getArtifact: (n) => sources.artifact(n, file),
    });

    expect(Object.fromEntries(result.failed)).toEqual({});
    expect(Object.keys(result.record.state)).toContain('clone.sub');
    expect(put).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();
    expect(await clients.pub.getBlockNumber()).toBe(head);
    expect(await clients.pub.getTransactionCount({ address: clients.wallet.account.address })).toBe(nonce);
    expect(await sources.storage.readBlob(result.record.miscUrl)).toBeNull();
    const misc = await result.readBlob(result.record.miscUrl);
    expect(misc.artifacts.PlanFixture.deployedBytecode).toBe(fixture.deployedBytecode);
  }, 60000);

  it('a step that fails inside a clone is kept under the clone step, not under its own name', async () => {
    const storage = fixtureStorage();
    // CREATE2 package already on the chain: its nested build collides, as the nested definitions keep their own rules
    await buildFixtureRecord(live.url, rawDef('synth-sub'), storage);
    const file = await cannonfile('synth-clone', [
      '[clone.sub]',
      'source = "synth-sub:1.0.0"',
      'target = "synth-sub-copy:1.0.0"',
      `chainId = ${CHAIN_ID}`,
    ]);

    const { result } = await synth(file, storage);

    expect(Array.from(result.failed.keys())).toEqual(['clone.sub']);
    // the first nested failure; `invoke.setValue` fails after it, as a dependent
    expect(result.failed.get('clone.sub')).toMatch(/^deploy\.fixture: The contract at the create2 destination 0x/);
    expect(result.record.status).toBe('partial');
  }, 60000);

  it('continueOnExisting sets ifExists on every deploy and router step, and leaves its input alone', () => {
    const raw = {
      ...rawDef('synth-patch'),
      router: { r: { contracts: ['fixture'] } },
    } as unknown as RawChainDefinition;
    const before = JSON.parse(JSON.stringify(raw));

    const patched = continueOnExisting(raw) as any;

    expect(patched.deploy.fixture.ifExists).toBe('continue');
    expect(patched.router.r.ifExists).toBe('continue');
    expect(patched.invoke.setValue.ifExists).toBeUndefined();
    expect(raw).toEqual(before);
  });

  it('refuses a cannonfile with an unknown template access', async () => {
    const file = await cannonfile('synth-nope', [
      '[deploy.fixture]',
      'artifact = "PlanFixture"',
      'args = ["<%= settings.nope %>"]',
    ]);

    await expect(synth(file)).rejects.toThrow(/settings\.nope in deploy\.fixture/);
  }, 60000);
});
