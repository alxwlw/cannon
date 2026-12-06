import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import toml from '@iarna/toml';
import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import { RawChainDefinition } from '@usecannon/builder';
import commandsConfig from './commands/config';
import fixture from './commands/plan/__fixtures__/PlanFixture.json';
import { buildFixtureRecord, fixtureClients, localFixtureStorage } from './commands/plan/__fixtures__/record';
import { spawnAnvil } from './commands/plan/__fixtures__/anvil';
import { StepResult } from './commands/plan/types';

// jest.isolateModules gives every run its own copy of the CLI modules, but a registered mock reaches them all: the
// spy is on the real function, so a derived account is counted wherever in the CLI it happens
jest.mock('viem/accounts', () => {
  const actual = jest.requireActual('viem/accounts');
  return { ...actual, privateKeyToAccount: jest.fn(actual.privateKeyToAccount) };
});

const CHAIN_ID = 13370;
// anvil's public test key: the first account of the mnemonic every local anvil funds
const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OWNER = viem.getAddress('0x0000000000000000000000000000000000000b0b');
const abi = fixture.abi as viem.Abi;
// a hints module whose enumeration prints to stdout: what a run prints on the way
const NOISY = path.join(__dirname, 'commands/plan/__fixtures__/hints-noisy.cjs');

const def = (name: string, extra: Partial<RawChainDefinition> = {}): RawChainDefinition => ({
  name,
  version: '1.0.0',
  deploy: { fixture: { artifact: 'PlanFixture', args: [OWNER] } },
  invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
  ...extra,
});

const ENV = [
  'CANNON_DIRECTORY',
  'CANNON_REGISTRY_PRIORITY',
  'CANNON_PRIVATE_KEY',
  'CANNON_REGISTRY_ADDRESS',
  'CANNON_REGISTRY_RPC_URL',
  'CANNON_REGISTRY_CHAIN_ID',
] as const;

describe('cannon plan command', () => {
  const exitCodeBefore = process.exitCode;
  const envBefore = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  let node: { url: string; stop(): Promise<void> } | undefined;
  let url: string;
  let tmp: string;
  let local: ReturnType<typeof localFixtureStorage>;
  let stdout: jest.SpyInstance;

  // The registry providers a run creates (eth-provider) re-arm a reconnect timer for ever and are not reachable from
  // here to close. The timers are recorded, and unref'd at teardown, so they do not keep the jest worker alive.
  const realSetTimeout = global.setTimeout;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let tornDown = false;

  const printed = () => stdout.mock.calls.map((c) => String(c[0])).join('');
  // commander keeps option values between parses, so every run gets a fresh program; the CLI settings are memoized per
  // module instance, so a fresh one also reads the environment again. The command itself (`commands/plan/command` and
  // what it imports, `rpc.ts` among them) is loaded by a dynamic import that runs after `isolateModules` returns: it
  // comes from this file's registry, shared by every run
  const run = (...args: string[]) => {
    let cli!: typeof import('./index').default;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      cli = require('./index').default;
    });
    return cli.parseAsync(['node', 'cannon', 'plan', ...args]);
  };

  beforeAll(async () => {
    global.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const timer = realSetTimeout(...args);
      if (tornDown) timer.unref();
      else timers.add(timer);
      return timer;
    }) as typeof setTimeout;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-plan-command-'));
    process.env.CANNON_DIRECTORY = path.join(tmp, 'cannon');
    process.env.CANNON_REGISTRY_PRIORITY = 'offline';
    // The settings the command reads are memoized once for this file (`sources.ts` and what it imports come from this
    // file's registry, see `run`): the first run fixes them. With a key in the environment from the start they hold it,
    // so a run that made a signer of it shows in the tests that count the derivations, whichever test runs first.
    process.env.CANNON_PRIVATE_KEY = ANVIL_KEY;
    local = localFixtureStorage(path.join(tmp, 'cannon'));
    // its own process, outside `runRpc`: the fork of a cannonfile run starts through `runRpc`, which stops the node it
    // started before, and the `rpc.ts` of the command is this file's
    node = await spawnAnvil({ chainId: CHAIN_ID });
    url = node.url;
    // the CLI builds its registry providers before it looks at the priority: point them at the local node, so no
    // run reaches a public RPC
    process.env.CANNON_REGISTRY_ADDRESS = viem.getAddress('0x0000000000000000000000000000000000000c0c');
    process.env.CANNON_REGISTRY_RPC_URL = url;
    process.env.CANNON_REGISTRY_CHAIN_ID = String(CHAIN_ID);
    // a fresh version stamp: the preAction version check then looks nothing up (no DNS, no `npm view`)
    await fs.mkdir(path.join(tmp, 'cannon'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'cannon', 'version'), `0.0.0:${Math.floor(Date.now() / 1000)}`);
  }, 60000);

  beforeEach(() => {
    process.exitCode = undefined;
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    process.exitCode = exitCodeBefore;
    for (const k of ENV) {
      if (envBefore[k] === undefined) delete process.env[k];
      else process.env[k] = envBefore[k];
    }
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    await node?.stop();
    // after the node is gone the providers fail and re-arm: whatever they arm from now on is unref'd as it is created (the
    // wrapper stays: the test environment is dropped with the file)
    tornDown = true;
    timers.forEach((t) => t.unref());
  }, 60000);

  /** a package that clones another, both only in the cannon directory */
  const buildCloning = async (name: string) => {
    await buildFixtureRecord(url, def(`${name}-child`), local);
    await buildFixtureRecord(
      url,
      {
        name,
        version: '1.0.0',
        clone: { x: { source: `${name}-child:1.0.0`, target: `${name}-cloned:1.0.0` } },
      },
      local
    );
  };

  it('an untouched package from the cannon directory: markdown report on stdout, exit 0', async () => {
    await buildFixtureRecord(url, def('plan-cli-untouched'), local);
    await run('plan-cli-untouched:1.0.0', '-n', url);
    expect(printed()).toMatch(/^# cannon plan — plan-cli-untouched:1\.0\.0@main\n/);
    expect(process.exitCode).toBe(0);
  });

  it('holds no key: CANNON_PRIVATE_KEY in the environment makes no signer', async () => {
    // anvil's public test key: the first account of the mnemonic every local anvil funds
    process.env.CANNON_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    const account = viemAccounts.privateKeyToAccount as jest.Mock;
    account.mockClear();
    try {
      await buildFixtureRecord(url, def('plan-cli-nokey'), local);
      await run('plan-cli-nokey:1.0.0', '-n', url);
      expect(process.exitCode).toBe(0);
      // the settings check the key they hold with one bare derivation (`isPrivateKey`, called from `settings.ts` and
      // kept out of this task's scope); a signer is the derivation that carries a nonce manager (`util/provider.ts`)
      expect(account.mock.calls.filter((c) => c[1] !== undefined)).toEqual([]);
    } finally {
      delete process.env.CANNON_PRIVATE_KEY;
    }
  });

  it('a value changed on the chain since the build: drift, exit 2 through process.exitCode', async () => {
    const b = await buildFixtureRecord(url, def('plan-cli-drift'), local);
    const { chain, pub, wallet } = fixtureClients(url, CHAIN_ID);
    const hash = await wallet.writeContract({
      address: b.addresses.fixture,
      abi,
      functionName: 'setValue',
      args: [99n],
      chain,
    });
    await pub.waitForTransactionReceipt({ hash });

    await run('plan-cli-drift:1.0.0', '-n', url);
    expect(process.exitCode).toBe(2);
  });

  it('a package that clones another, both only in the cannon directory: rows of both in sync, exit 0', async () => {
    await buildCloning('plan-cli-parent');
    await run('plan-cli-parent:1.0.0', '-n', url, '--json');
    const report = JSON.parse(printed());
    expect(report.steps.map((s: StepResult) => [s.pkg, s.step, s.status])).toEqual([
      ['plan-cli-parent:1.0.0@main.x', 'deploy.fixture', 'in-sync'],
      ['plan-cli-parent:1.0.0@main.x', 'invoke.setValue', 'in-sync'],
    ]);
    expect(process.exitCode).toBe(0);
  });

  it('--depth 0 leaves the cloned package out', async () => {
    await buildCloning('plan-cli-shallow');
    await run('plan-cli-shallow:1.0.0', '-n', url, '--json', '--depth', '0');
    expect(JSON.parse(printed()).steps.map((s: StepResult) => [s.step, s.status])).toEqual([['clone.x', 'unchecked']]);
  });

  it('--json: stdout is the JSON report alone; what the run prints goes to stderr', async () => {
    await buildFixtureRecord(url, def('plan-cli-json'), local);
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const write = process.stdout.write;
    await run('plan-cli-json:1.0.0', '-n', url, '--json', '--hints', NOISY);
    expect(JSON.parse(printed())).toMatchObject({ version: 1, package: 'plan-cli-json:1.0.0@main', chainId: CHAIN_ID });
    expect(stderr.mock.calls.map((c) => String(c[0]))).toContain('a note from the hints module\n');
    expect(process.stdout.write).toBe(write);
  });

  it('--json: stdout is put back when the run fails', async () => {
    await buildFixtureRecord(url, def('plan-cli-fails'), local);
    const write = process.stdout.write;
    // the failure comes from inside plan(), after the run started: a hints file that is not there
    const missing = path.join(tmp, 'no-such-hints.cjs');
    await expect(run('plan-cli-fails:1.0.0', '-n', url, '--json', '--hints', missing)).rejects.toThrow(`--hints ${missing}`);
    expect(process.stdout.write).toBe(write);
    expect(printed()).toBe('');
  });

  it('--json: stdout is put back when building the sources fails', async () => {
    await buildFixtureRecord(url, def('plan-cli-src-fails'), local);
    const write = process.stdout.write;
    // the failure comes from the live sources, before plan() runs: a block above the head
    await expect(run('plan-cli-src-fails:1.0.0', '-n', url, '--json', '--block', '999999999')).rejects.toThrow(
      'above the chain head'
    );
    expect(process.stdout.write).toBe(write);
    expect(printed()).toBe('');
  });

  it('-c other than the chain of the RPC: refused with a thrown error, nothing on stdout', async () => {
    await buildFixtureRecord(url, def('plan-cli-chain-flag'), local);
    await expect(run('plan-cli-chain-flag:1.0.0', '-n', url, '-c', '1', '--json')).rejects.toThrow(
      'the RPC at the given URL is chain 13370, but --chain-id is 1'
    );
    expect(printed()).toBe('');
  });

  it('a markdown run leaves stdout alone: the note of the hints module, then the report', async () => {
    await buildFixtureRecord(url, def('plan-cli-md'), local);
    await run('plan-cli-md:1.0.0', '-n', url, '--hints', NOISY);
    expect(printed()).toMatch(/^a note from the hints module\n# cannon plan — plan-cli-md:1\.0\.0@main\n/);
  });

  it('--out writes plan.json and plan.md into a directory it creates, and still prints to stdout', async () => {
    await buildFixtureRecord(url, def('plan-cli-out'), local);
    const out = path.join(tmp, 'nested', 'out');
    await run('plan-cli-out:1.0.0', '-n', url, '-o', out);
    const json = JSON.parse(await fs.readFile(path.join(out, 'plan.json'), 'utf8'));
    expect(json).toMatchObject({ version: 1, package: 'plan-cli-out:1.0.0@main' });
    expect(json.steps.map((s: StepResult) => [s.step, s.status])).toEqual([
      ['deploy.fixture', 'in-sync'],
      ['invoke.setValue', 'in-sync'],
    ]);
    expect(await fs.readFile(path.join(out, 'plan.md'), 'utf8')).toBe(printed());
  });

  it('the flags reach plan(): --block pins the reads, --no-bytecode drops the bytecode row, --cannonfile lists pending', async () => {
    const b = await buildFixtureRecord(url, def('plan-cli-flags'), local);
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
    const file = path.join(tmp, 'cannonfile.toml');
    await fs.writeFile(
      file,
      [
        'name = "plan-cli-flags"',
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

    await run(
      'plan-cli-flags:1.0.0',
      '-n',
      url,
      '-c',
      String(CHAIN_ID),
      '--block',
      String(before),
      '--no-bytecode',
      '--cannonfile',
      file,
      '--json'
    );
    const report = JSON.parse(printed());
    expect(report.block).toBe(before.toString());
    expect(report.steps.map((s: StepResult) => [s.step, s.status])).toEqual([['invoke.setValue', 'in-sync']]);
    expect(report.pending).toEqual([{ step: 'invoke.setLimit', change: 'added' }]);
    expect(process.exitCode).toBe(2);
  });

  it('--safe is checksummed before plan() sees it: a lower-case address is named in its checksum form', async () => {
    await buildFixtureRecord(url, def('plan-cli-safe-sum'), local);
    const file = path.join(tmp, 'plan-cli-safe-sum.toml');
    await fs.writeFile(
      file,
      toml.stringify({
        name: 'plan-cli-safe-sum',
        version: '1.0.0',
        deploy: { fixture: { artifact: 'PlanFixture', args: [OWNER] } },
        invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
      } as unknown as toml.JsonMap)
    );
    const sum = viem.getAddress('0x41675C099F32341bf84BFc5382aF534df5C7461a');
    expect(sum).not.toBe(sum.toLowerCase());
    // no code on this node at that address: the refusal names the address as plan() got it
    await expect(
      run('plan-cli-safe-sum:1.0.0', '-n', url, '--cannonfile', file, '--safe', sum.toLowerCase())
    ).rejects.toThrow(`--safe ${sum} is not a Safe at block`);
  });

  it('refuses without --rpc-url', async () => {
    await expect(run('pkg:1.0.0')).rejects.toThrow('--rpc-url is required');
    expect(printed()).toBe('');
  });

  it.each([
    ['--depth', 'abc'],
    ['--depth', '-1'],
    ['--depth', '1.5'],
    ['--depth', ''],
    ['--chain-id', 'abc'],
    ['--chain-id', '1.5'],
    ['--chain-id', '-1'],
    ['--chain-id', ''],
    ['--block', 'abc'],
    ['--block', '-5'],
    ['--block', '0x10'],
    ['--block', '9007199254740993'],
  ])('refuses %s %s with a named one-line error, before the run', async (flag, value) => {
    // plan() would go to this URL: another error would mean the flag check did not stop the command first
    await expect(run('pkg:1.0.0', '-n', 'http://rpc.invalid', flag, value)).rejects.toThrow(
      new Error(`${flag} must be a non-negative integer, got "${value}"`)
    );
    expect(printed()).toBe('');
  });

  it.each([
    ['--safe', 'not-an-address', '--safe must be an address, got "not-an-address"'],
    ['--safe', '0x1234', '--safe must be an address, got "0x1234"'],
    ['--safe-multisend', '0xzz', '--safe-multisend must be an address, got "0xzz"'],
    ['--safe-nonce', '-1', '--safe-nonce must be a non-negative integer, got "-1"'],
    ['--safe-nonce', '1.5', '--safe-nonce must be a non-negative integer, got "1.5"'],
  ])('refuses %s %s with a named one-line error, before the run', async (flag, value, message) => {
    // plan() would go to this URL: another error would mean the flag check did not stop the command first
    await expect(run('pkg:1.0.0', '-n', 'http://rpc.invalid', '--safe-nonce', '0', flag, value)).rejects.toThrow(
      new Error(message)
    );
    expect(printed()).toBe('');
  });

  it('the --safe usage errors show before the RPC is asked anything', async () => {
    // the RPC does not exist: a read of it would fail with a transport error instead of the usage error
    const rpc = ['-n', 'http://rpc.invalid'];
    const file = path.join(tmp, 'usage.toml');
    await expect(run('pkg:1.0.0', ...rpc, '--safe-nonce', '5')).rejects.toThrow(new Error('--safe-nonce needs --safe'));
    await expect(run('pkg:1.0.0', ...rpc, '--safe-signatures', 'x.json')).rejects.toThrow(
      new Error('--safe-signatures needs --safe')
    );
    await expect(run('pkg:1.0.0', ...rpc, '--safe-multisend', '0x9641d764fc13c8B624c04430C7356C1C7C8102e2')).rejects.toThrow(
      new Error('--safe-multisend needs --safe')
    );
    await expect(run('pkg:1.0.0', ...rpc, '--safe', '0x41675C099F32341bf84BFc5382aF534df5C7461a')).rejects.toThrow(
      new Error('--safe needs --cannonfile: the batches are the steps the cannonfile adds to the record')
    );
    await expect(run(file, ...rpc, '--safe', '0x41675C099F32341bf84BFc5382aF534df5C7461a')).rejects.toThrow(
      /^--safe needs a package record and --cannonfile: .*usage\.toml is a cannonfile run without a record/
    );
    expect(printed()).toBe('');
  });

  it('the --safe flags reach plan(): each one is named by the refusal that needs --safe', async () => {
    const sigs = path.join(tmp, 'sigs.json');
    const safe = '0x41675C099F32341bf84BFc5382aF534df5C7461a';
    await buildFixtureRecord(url, def('plan-cli-safe-flags'), local);
    const ref = ['plan-cli-safe-flags:1.0.0', '-n', url];
    await expect(run(...ref, '--safe-nonce', '5')).rejects.toThrow(new Error('--safe-nonce needs --safe'));
    await expect(run(...ref, '--safe-signatures', sigs)).rejects.toThrow(new Error('--safe-signatures needs --safe'));
    await expect(run(...ref, '--safe-multisend', safe)).rejects.toThrow(new Error('--safe-multisend needs --safe'));
    // a lower-case address is an address, and reaches plan(): which then wants a cannonfile
    await expect(run(...ref, '--safe', safe.toLowerCase())).rejects.toThrow(
      new Error('--safe needs --cannonfile: the batches are the steps the cannonfile adds to the record')
    );
    expect(printed()).toBe('');
  });

  it('accepts 0 for --depth and --block', async () => {
    await buildFixtureRecord(url, def('plan-cli-zero'), local);
    await run('plan-cli-zero:1.0.0', '-n', url, '--json', '--depth', '0', '--block', '0');
    expect(JSON.parse(printed()).block).toBe('0');
  });

  /** The cannonfile of `raw` in a forge project of its own: the artifact in `out/`, as `forge build` leaves it. */
  const forgeProject = async (raw: RawChainDefinition) => {
    const proj = path.join(tmp, raw.name);
    await fs.mkdir(path.join(proj, 'out', 'PlanFixture.sol'), { recursive: true });
    await fs.writeFile(path.join(proj, 'foundry.toml'), '[profile.default]\nsrc = "src"\nout = "out"\n');
    await fs.writeFile(
      path.join(proj, 'out', 'PlanFixture.sol', 'PlanFixture.json'),
      JSON.stringify({
        abi: fixture.abi,
        bytecode: { object: fixture.bytecode, linkReferences: {} },
        deployedBytecode: { object: fixture.deployedBytecode, linkReferences: {} },
        metadata: { settings: { compilationTarget: { 'src/PlanFixture.sol': 'PlanFixture' } } },
      })
    );
    const cannonfile = path.join(proj, 'cannonfile.toml');
    await fs.writeFile(cannonfile, toml.stringify(raw as unknown as toml.JsonMap));
    return cannonfile;
  };

  it('a cannonfile path runs without a record', async () => {
    const raw: RawChainDefinition = {
      name: 'plan-cli-recordless',
      version: '1.0.0',
      deploy: {
        fixture: { artifact: 'PlanFixture', args: [OWNER], create2: true, salt: 'plan-cli-recordless' },
        // not CREATE2: resolved by its anchor alone, so the rows are in sync only if --anchors reaches the run
        plain: { artifact: 'PlanFixture', args: [OWNER] },
      },
      invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
    };
    const b = await buildFixtureRecord(url, raw, local);
    const cannonfile = await forgeProject(raw);
    const anchors = path.join(tmp, 'anchors.json');
    await fs.writeFile(anchors, JSON.stringify({ 'contracts.plain': b.addresses.plain }));
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.env.CANNON_PRIVATE_KEY = ANVIL_KEY;
    const account = viemAccounts.privateKeyToAccount as jest.Mock;
    account.mockClear();
    try {
      await run(cannonfile, '-n', url, '--json', '--anchors', anchors);
      expect(process.exitCode).toBe(0);
      const report = JSON.parse(printed());
      expect(report).toMatchObject({ package: 'plan-cli-recordless:1.0.0@main', chainId: CHAIN_ID, mode: 'recordless' });
      expect(report.steps.map((s: StepResult) => [s.step, s.status, s.target?.address])).toEqual([
        ['deploy.fixture', 'in-sync', b.addresses.fixture],
        ['deploy.plain', 'in-sync', b.addresses.plain],
        ['invoke.setValue', 'in-sync', b.addresses.fixture],
      ]);
      // a signer is the derivation that carries a nonce manager (`util/provider.ts`): none, not even on the fork
      expect(account.mock.calls.filter((c) => c[1] !== undefined)).toEqual([]);
    } finally {
      delete process.env.CANNON_PRIVATE_KEY;
    }
  }, 60000);

  it('a cannonfile run in Markdown: stdout starts with the report, the start of the fork goes to stderr', async () => {
    const raw: RawChainDefinition = {
      name: 'plan-cli-recordless-md',
      version: '1.0.0',
      deploy: { fixture: { artifact: 'PlanFixture', args: [OWNER], create2: true, salt: 'plan-cli-recordless-md' } },
    };
    await buildFixtureRecord(url, raw, local);
    const cannonfile = await forgeProject(raw);
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // in a process console.log writes to process.stdout, jest's console does not: this run gets the process's console
    jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      process.stdout.write(util.format(...args) + '\n');
    });

    await run(cannonfile, '-n', url);

    expect(printed()).toMatch(/^# cannon plan — plan-cli-recordless-md:1\.0\.0@main\n/);
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain('Anvil instance running on');
    expect(process.exitCode).toBe(0);
  }, 60000);

  it('its help documents the exit codes, the exports of a hints module and the cannonfile run', () => {
    const config = commandsConfig.plan;
    expect(config.description).toContain('Exit code: 0 in sync, 2 drift or pending changes, 1 the run failed');
    const hints = (config.options ?? []).find((o) => o.flags === '--hints <file>');
    expect(hints?.description).toMatch(/`checks`.*`skip`.*`enumerations`/);
    const [packageRef] = config.arguments ?? [];
    expect(packageRef.description).toContain('cannonfile');
    expect(packageRef.description).toContain('without a record');
    const anchors = (config.options ?? []).find((o) => o.flags === '--anchors <file>');
    expect(anchors?.description).toContain('contracts.');
    for (const flag of ['--safe <address>', '--safe-nonce <n>', '--safe-signatures <file>', '--safe-multisend <address>']) {
      expect((config.options ?? []).find((o) => o.flags === flag)?.description).toBeTruthy();
    }
    const sigs = (config.options ?? []).find((o) => o.flags === '--safe-signatures <file>');
    expect(sigs?.description).toContain('makes the exit code 2');
    expect(sigs?.description).toContain('under a hash no batch has');
  });
});
