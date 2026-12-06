import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as viem from 'viem';
import * as viemAccounts from 'viem/accounts';
import { RawChainDefinition } from '@usecannon/builder';
import fixture from '../__fixtures__/PlanFixture.json';
import { spawnAnvil } from '../__fixtures__/anvil';
import { buildFixtureRecord, FIXTURE_ACCOUNT, fixtureClients, fixtureSources, fixtureStorage } from '../__fixtures__/record';
import { SAFE_OWNERS, deploySafe, installSafe141, signSafeTx } from '../__fixtures__/safe';
import { plan, PlanOptions } from '../index';
import { toMarkdown } from '../report';
import { exitCodeOf } from '../rows';
import { onChainSafeTxHash } from './probe';
import type { SafeBatchStage, SafeTx, SignerStage } from './types';

const CHAIN_ID = 13370;
const NAME = 'plan-safe-acceptance';
const MULTISEND_141 = viem.getAddress('0x9641d764fc13c8B624c04430C7356C1C7C8102e2');
const ALLOWED = viem.getAddress('0x00000000000000000000000000000000000a110e');
const abi = fixture.abi as viem.Abi;
const OWNERS = SAFE_OWNERS.slice(0, 3);
const EOA = SAFE_OWNERS[3];

const SAFE_ABI = viem.parseAbi([
  'function nonce() view returns (uint256)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)',
]);

// the Safe checks signatures in ascending order of the owner address
const joinSignatures = (sigs: { signer: viem.Address; sig: viem.Hex }[]): viem.Hex =>
  viem.concat([...sigs].sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1)).map((s) => s.sig));

const toTx = (b: SafeBatchStage): SafeTx => ({
  to: b.tx.to as viem.Address,
  value: BigInt(b.tx.value),
  data: b.tx.data as viem.Hex,
  operation: b.tx.operation,
  safeTxGas: BigInt(b.tx.safeTxGas),
  baseGas: BigInt(b.tx.baseGas),
  gasPrice: BigInt(b.tx.gasPrice),
  gasToken: b.tx.gasToken as viem.Address,
  refundReceiver: b.tx.refundReceiver as viem.Address,
  nonce: BigInt(b.tx.nonce),
});

// The tests run in order and share the chain: the third executes the batches that the first printed, the fourth
// relies on the nonce that execution leaves. The first, second and fifth pass alone with `-t`.
describe('cannon plan --safe on a Safe 1.4.1 2-of-3, end to end', () => {
  let tmp: string;
  let live: { url: string; stop(): Promise<void> };
  let safe: viem.Address;
  let fixtureAddress: viem.Address;
  let cannonfile: string;

  const options = (over: Partial<PlanOptions> = {}): PlanOptions => ({
    packageRef: `${NAME}:1.0.0`,
    bytecode: true,
    cannonfile,
    safe,
    ...over,
  });
  // a fresh `sources` for each run: the fork and the chain reader are per run
  const run = async (over: Partial<PlanOptions> = {}) => plan(options(over), await sources());
  let sources: () => Promise<Awaited<ReturnType<typeof fixtureSources>>>;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-plan-safe-acceptance-'));
    live = await spawnAnvil({ chainId: CHAIN_ID });
    await installSafe141(live.url);
    safe = await deploySafe(live.url, { owners: OWNERS.map((o) => o.address), threshold: 2 });

    const raw: RawChainDefinition = {
      name: NAME,
      version: '1.0.0',
      deploy: { fixture: { artifact: 'PlanFixture', args: [safe], create2: true } },
      invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['42'] } },
    };
    const storage = fixtureStorage();
    const built = await buildFixtureRecord(live.url, raw, storage);
    fixtureAddress = built.addresses.fixture;
    sources = () => fixtureSources(live.url, storage);

    cannonfile = path.join(tmp, 'cannonfile.toml');
    await fs.writeFile(
      cannonfile,
      [
        `name = "${NAME}"`,
        'version = "1.0.0"',
        '[deploy.fixture]',
        'artifact = "PlanFixture"',
        `args = ["${safe}"]`,
        'create2 = true',
        '[invoke.setValue]',
        'target = ["fixture"]',
        'func = "setValue"',
        'args = ["43"]',
        '[invoke.allow]',
        'target = ["fixture"]',
        'func = "addToAllowlist"',
        `args = ["${ALLOWED}"]`,
        'depends = ["invoke.setValue"]',
        '[invoke.limit]',
        'target = ["fixture"]',
        'func = "setLimit"',
        'args = ["7", "5"]',
        `from = "${EOA.address}"`,
        'depends = ["invoke.allow"]',
        '[invoke.delay]',
        'target = ["fixture"]',
        'func = "setDelay"',
        'args = ["9"]',
        'depends = ["invoke.limit"]',
        '',
      ].join('\n')
    );
  }, 180_000);

  afterAll(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    await live?.stop();
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const stagesOf = (r: Awaited<ReturnType<typeof plan>>) => r.safe!.stages;

  it("prints two batches around the EOA stage, with Safe's own hashes", async () => {
    const report = await run();
    expect(report.safe?.errors).toEqual([]);
    const stages = stagesOf(report);
    expect(stages.map((s) => s.kind)).toEqual(['batch', 'signer', 'batch']);
    const [b1, s, b2] = stages as [SafeBatchStage, SignerStage, SafeBatchStage];
    expect(b1.nonce).toBe('0');
    expect(b1.calls.map((c) => c.step)).toEqual(['invoke.setValue', 'invoke.allow']);
    expect(b1.tx.operation).toBe(1);
    expect(b1.tx.to).toBe(MULTISEND_141);
    expect(s.signer).toBe(EOA.address);
    expect(s.calls.map((c) => c.step)).toEqual(['invoke.limit']);
    expect(b2.nonce).toBe('1');
    expect(b2.calls.map((c) => c.step)).toEqual(['invoke.delay']);
    expect(b2.tx.operation).toBe(0);

    const reader = (await sources()).chain;
    for (const b of [b1, b2]) {
      expect(b.safeTxHash).toBe(await onChainSafeTxHash(reader, safe, toTx(b)));
    }
    expect(b1.calls[0].func).toBe('setValue');
    expect(b1.calls[0].args).toEqual(['43']);
    expect(exitCodeOf(report)).toBe(2);
    const md = toMarkdown(report);
    expect(md).toContain('## Safe');
    expect(md.split('cast safe propose').length - 1).toBe(2);
  }, 180_000);

  it("checks the owners' signatures and refuses a stranger's", async () => {
    const first = stagesOf(await run()).filter((s): s is SafeBatchStage => s.kind === 'batch');
    const sigFile: Record<string, viem.Hex[]> = {};
    for (const [i, b] of first.entries()) {
      const tx = toTx(b);
      const sigs = await Promise.all(OWNERS.slice(0, 2).map((o) => signSafeTx(o, { chainId: CHAIN_ID, safe, tx })));
      if (i === 0) sigs.push(await signSafeTx(EOA, { chainId: CHAIN_ID, safe, tx }));
      sigFile[b.safeTxHash] = sigs;
    }
    const file = path.join(tmp, 'sigs.json');
    await fs.writeFile(file, JSON.stringify(sigFile));
    const batches = stagesOf(await run({ safeSignatures: file })).filter((s): s is SafeBatchStage => s.kind === 'batch');
    expect(batches.map((b) => b.confirmations)).toEqual([2, 2]);
    const stranger = batches[0].signatures.find((r) => r.signer === EOA.address)!;
    expect(stranger.owner).toBe(false);
    expect(stranger.accepted).toBe(false);
    expect(stranger.error).toContain('GS026');
  }, 180_000);

  // leaves nonce 2 on the Safe and the values of the cannonfile on the chain: the next test relies on it
  it('the batches the command printed execute on the chain', async () => {
    const [b1, s, b2] = stagesOf(await run()) as [SafeBatchStage, SignerStage, SafeBatchStage];
    const { pub, wallet } = fixtureClients(live.url, CHAIN_ID);
    const signed = async (b: SafeBatchStage) =>
      joinSignatures(
        await Promise.all(
          OWNERS.slice(0, 2).map(async (o) => ({
            signer: o.address,
            sig: await signSafeTx(o, { chainId: CHAIN_ID, safe, tx: toTx(b) }),
          }))
        )
      );
    const exec = async (b: SafeBatchStage) => {
      const t = toTx(b);
      const hash = await wallet.writeContract({
        address: safe,
        abi: SAFE_ABI,
        functionName: 'execTransaction',
        args: [
          t.to,
          t.value,
          t.data,
          t.operation,
          t.safeTxGas,
          t.baseGas,
          t.gasPrice,
          t.gasToken,
          t.refundReceiver,
          await signed(b),
        ],
      });
      return pub.waitForTransactionReceipt({ hash });
    };

    const r1 = await exec(b1);
    const eoaWallet = viem.createWalletClient({
      account: EOA,
      chain: fixtureClients(live.url, CHAIN_ID).chain,
      transport: viem.http(live.url),
      pollingInterval: 50,
    });
    await wallet.sendTransaction({ to: EOA.address, value: viem.parseEther('1') });
    const call = s.calls[0];
    const r2 = await pub.waitForTransactionReceipt({
      hash: await eoaWallet.sendTransaction({ to: call.to as viem.Address, data: call.data as viem.Hex }),
    });
    const r3 = await exec(b2);
    expect([r1.status, r2.status, r3.status]).toEqual(['success', 'success', 'success']);

    const read = (functionName: string, args: unknown[] = []) =>
      pub.readContract({ address: fixtureAddress, abi, functionName, args } as never);
    expect(await read('getValue')).toBe(43n);
    expect(await read('getDelay')).toBe(9n);
    expect(await read('getLimit', [7n])).toBe(5n);
    expect(await read('getAllowlist')).toEqual([ALLOWED]);
  }, 180_000);

  // dependency: the previous test executed two batches
  it("a nonce below the Safe's is refused", async () => {
    const { pub } = fixtureClients(live.url, CHAIN_ID);
    expect(await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: 'nonce' })).toBe(2n);
    await expect(run({ safeNonce: 0n })).rejects.toThrow(`--safe-nonce 0 is below the nonce 2 of Safe ${safe}`);
    // the cannonfile still differs from the record, so the run has a batch: it takes the nonce of the chain
    const report = await run();
    const first = stagesOf(report).find((s): s is SafeBatchStage => s.kind === 'batch');
    expect(first?.nonce).toBe('2');
  }, 180_000);

  it('holds no key and sends nothing to the live chain', async () => {
    const { pub } = fixtureClients(live.url, CHAIN_ID);
    const state = async () => ({
      block: await pub.getBlockNumber(),
      nonce: await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: 'nonce' }),
      account: await pub.getTransactionCount({ address: FIXTURE_ACCOUNT.address }),
    });
    const s = await sources();
    const before = await state();
    const privateKeyToAccount = jest.spyOn(viemAccounts, 'privateKeyToAccount');
    const createWalletClient = jest.spyOn(viem, 'createWalletClient');
    let report;
    let keyCalls = -1;
    let calls: unknown[][] = [];
    try {
      report = await plan(options(), s);
    } finally {
      // read the spies before they are removed: `mockRestore` clears their calls
      keyCalls = privateKeyToAccount.mock.calls.length;
      calls = createWalletClient.mock.calls.slice();
      privateKeyToAccount.mockRestore();
      createWalletClient.mockRestore();
    }
    const after = await state();

    expect(report.safe?.stages.length).toBeGreaterThan(0);
    expect(keyCalls).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    for (const [cfg] of calls as [{ account?: unknown }][]) expect(typeof cfg?.account).toBe('string');
    expect(after).toEqual(before);
  }, 180_000);
});
