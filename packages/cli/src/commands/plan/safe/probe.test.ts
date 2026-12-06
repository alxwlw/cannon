import * as viem from 'viem';
import { spawnAnvil } from '../__fixtures__/anvil';
import { FIXTURE_ACCOUNT } from '../__fixtures__/record';
import { callKey, fakeReader } from '../__fixtures__/reader';
import { SAFE_141_FACTORY, SAFE_OWNERS, deploySafe, installSafe141 } from '../__fixtures__/safe';
import { PinnedChain, createChainReader } from '../read';
import { multiSendCandidates } from './abi';
import { safeTxHashes } from './hash';
import { onChainSafeTxHash, probeSafe, resolveMultiSend } from './probe';
import { toSafeTx } from './batch';
import type { CapturedTx } from './types';

const CHAIN_ID = 13370;
const A: viem.Address = '0x0000000000000000000000000000000000000c01';
const B: viem.Address = '0x0000000000000000000000000000000000000c02';
const FAKE_SAFE: viem.Address = '0x0000000000000000000000000000000000005afe';
const CANONICAL_141: viem.Address = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';

const captured = (to: viem.Address, value: bigint, data: viem.Hex): CapturedTx => ({
  step: 'invoke.x',
  from: FAKE_SAFE,
  to,
  value,
  data,
});

describe('safe probe', () => {
  let chain: { url: string; stop(): Promise<void> };
  let reader: PinnedChain;
  let safe: viem.Address;
  const owners = SAFE_OWNERS.slice(0, 3).map((a) => a.address);

  beforeAll(async () => {
    chain = await spawnAnvil({ chainId: CHAIN_ID });
    await installSafe141(chain.url);
    safe = await deploySafe(chain.url, { owners, threshold: 2 });
    reader = await createChainReader(chain.url);
  }, 60_000);

  afterAll(async () => {
    await chain?.stop();
  });

  it('probeSafe reads a Safe 1.4.1', async () => {
    const info = await probeSafe(reader, safe);
    const tx = toSafeTx([captured(A, 0n, '0x')], CANONICAL_141, 0n);

    expect(info).not.toBeNull();
    expect(info!.address).toBe(safe);
    expect(info!.version).toBe('1.4.1');
    expect(info!.threshold).toBe(2);
    expect([...info!.owners].sort()).toEqual([...owners].sort());
    expect(info!.nonce).toBe(0n);
    expect(info!.domainSeparator).toBe(safeTxHashes({ chainId: CHAIN_ID, safe, tx }).domainHash);
  }, 60_000);

  it('probeSafe is null for an EOA and for a contract that is not a Safe', async () => {
    expect(await probeSafe(reader, FIXTURE_ACCOUNT.address)).toBeNull();
    expect(await probeSafe(reader, SAFE_141_FACTORY)).toBeNull();
  }, 60_000);

  it('probeSafe refuses a Safe of an unsupported version', async () => {
    const fake = fakeReader({
      code: { [FAKE_SAFE]: '0x00' },
      values: { [callKey(FAKE_SAFE, 'VERSION', [])]: '1.5.0' },
    });

    const err = await probeSafe(fake, FAKE_SAFE).then(
      () => new Error('resolved'),
      (e) => e as Error
    );
    expect(err.message).toContain('1.5.0');
    expect(err.message).toContain(FAKE_SAFE);
    expect(err.message).toContain('1.3.0 and 1.4.1');
  });

  it('probeSafe is null without code and when VERSION() is not a string', async () => {
    const version = { [callKey(FAKE_SAFE, 'VERSION', [])]: '1.4.1' };
    const noCode = fakeReader({ values: version });
    const odd = fakeReader({ code: { [FAKE_SAFE]: '0x00' }, values: { [callKey(FAKE_SAFE, 'VERSION', [])]: 42n } });

    expect(await probeSafe(noCode, FAKE_SAFE)).toBeNull();
    expect(noCode.calls).toEqual([]);
    expect(await probeSafe(odd, FAKE_SAFE)).toBeNull();
  });

  it('probeSafe returns what the Safe answers', async () => {
    const domainSeparator = viem.keccak256('0x1234');
    const fake = fakeReader({
      code: { [FAKE_SAFE]: '0x00' },
      values: {
        [callKey(FAKE_SAFE, 'VERSION', [])]: '1.3.0',
        [callKey(FAKE_SAFE, 'getThreshold', [])]: 3n,
        [callKey(FAKE_SAFE, 'getOwners', [])]: [A, B],
        [callKey(FAKE_SAFE, 'nonce', [])]: 5n,
        [callKey(FAKE_SAFE, 'domainSeparator', [])]: domainSeparator,
      },
    });

    expect(await probeSafe(fake, FAKE_SAFE)).toEqual({
      address: FAKE_SAFE,
      version: '1.3.0',
      threshold: 3,
      owners: [A, B],
      nonce: 5n,
      domainSeparator,
    });
  });

  it('a transport error is not "not a Safe"', async () => {
    const down = Object.assign(new Error('HTTP request failed'), { name: 'HttpRequestError' });
    const fake = fakeReader({ code: { [FAKE_SAFE]: '0x00' }, values: { [callKey(FAKE_SAFE, 'VERSION', [])]: down } });

    await expect(probeSafe(fake, FAKE_SAFE)).rejects.toBe(down);
  });

  it("Safe's getTransactionHash equals safeTxHashes", async () => {
    const multiSend = multiSendCandidates('1.4.1')[0];
    const single = toSafeTx([captured(A, 7n, '0xabcd')], multiSend, 0n);
    const batch = toSafeTx([captured(A, 0n, '0x01'), captured(B, 3n, '0x0203')], multiSend, 5n);

    for (const tx of [single, batch]) {
      expect(await onChainSafeTxHash(reader, safe, tx)).toBe(safeTxHashes({ chainId: CHAIN_ID, safe, tx }).safeTxHash);
    }
    expect(batch.operation).toBe(1);
  }, 60_000);

  it('resolveMultiSend finds the canonical MultiSendCallOnly', async () => {
    expect(await resolveMultiSend(reader, '1.4.1')).toBe(CANONICAL_141);

    await expect(resolveMultiSend(reader, '1.4.1', A)).rejects.toThrow(A);

    const [first, second] = multiSendCandidates('1.3.0');
    const err = await resolveMultiSend(reader, '1.3.0').then(
      () => new Error('resolved'),
      (e) => e as Error
    );
    expect(err.message).toContain(first);
    expect(err.message).toContain(second);
    expect(err.message).toContain('--safe-multisend');
  }, 60_000);
});
