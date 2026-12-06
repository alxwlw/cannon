import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as viem from 'viem';
import { spawnAnvil } from '../__fixtures__/anvil';
import {
  SAFE_141_FALLBACK_HANDLER,
  SAFE_OWNERS,
  approvedSignature,
  contractSignature,
  deploySafe,
  ethSignSafeTx,
  installSafe141,
  signSafeTx,
} from '../__fixtures__/safe';
import { ChainReader, PinnedChain, createChainReader } from '../read';
import { SAFE_ABI, multiSendCandidates } from './abi';
import { toSafeTx } from './batch';
import { safeTxHashes } from './hash';
import { SafeInfo, probeSafe } from './probe';
import { loadSignatures, splitSignatures, verifyBatch } from './signatures';
import type { CapturedTx, SafeTx } from './types';

const CHAIN_ID = 13370;
const TARGET: viem.Address = '0x0000000000000000000000000000000000000c01';
const [OWNER0, OWNER1, OWNER2, STRANGER] = SAFE_OWNERS;

const HANDLER_ABI = viem.parseAbi([
  'function getMessageHashForSafe(address safe, bytes message) view returns (bytes32)',
] as const);
const APPROVE_ABI = viem.parseAbi(['function approveHash(bytes32 hashToApprove)'] as const);

describe('safe signatures', () => {
  let chain: { url: string; stop(): Promise<void> };
  let reader: PinnedChain;
  let safeA: SafeInfo;
  let tx: SafeTx;
  let hash: viem.Hex;
  let tmp: string;

  const sig0 = () => signSafeTx(OWNER0, { chainId: CHAIN_ID, safe: safeA.address, tx });
  const verify = (blob?: viem.Hex) => verifyBatch({ reader, safe: safeA, tx, safeTxHash: hash, blob });

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-signatures-'));
    chain = await spawnAnvil({ chainId: CHAIN_ID });
    await installSafe141(chain.url);
    const addr = await deploySafe(chain.url, {
      owners: [OWNER0, OWNER1, OWNER2].map((a) => a.address),
      threshold: 2,
    });
    reader = await createChainReader(chain.url);
    safeA = (await probeSafe(reader, addr))!;
    const call: CapturedTx = { step: 'invoke.x', from: addr, to: TARGET, value: 0n, data: '0x' };
    tx = toSafeTx([call], multiSendCandidates('1.4.1')[0], 0n);
    hash = safeTxHashes({ chainId: CHAIN_ID, safe: addr, tx }).safeTxHash;
  }, 60_000);

  afterAll(async () => {
    await chain?.stop();
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  it('an EIP-712 signature of an owner is accepted', async () => {
    const res = await verify(await sig0());

    expect(res.signatures).toEqual([
      { safeTxHash: hash, signer: OWNER0.address, kind: 'ecdsa', owner: true, accepted: true },
    ]);
    expect(res.approvedOnChain).toEqual([]);
    expect(res.confirmations).toBe(1);
  }, 60_000);

  it('an eth_sign signature of an owner is accepted', async () => {
    const res = await verify(await ethSignSafeTx(OWNER1, hash));

    expect(res.signatures).toEqual([
      { safeTxHash: hash, signer: OWNER1.address, kind: 'eth_sign', owner: true, accepted: true },
    ]);
    expect(res.confirmations).toBe(1);
  }, 60_000);

  it('a signature of a non-owner is refused with GS026', async () => {
    const res = await verify(await signSafeTx(STRANGER, { chainId: CHAIN_ID, safe: safeA.address, tx }));

    expect(res.signatures).toHaveLength(1);
    expect(res.signatures[0]).toMatchObject({ signer: STRANGER.address, kind: 'ecdsa', owner: false, accepted: false });
    expect(res.signatures[0].error).toContain('GS026');
    expect(res.confirmations).toBe(0);
  }, 60_000);

  it('a signature under another hash is refused and does not count', async () => {
    const other = await signSafeTx(OWNER0, { chainId: CHAIN_ID, safe: safeA.address, tx: { ...tx, nonce: 7n } });
    const res = await verify(other);

    expect(res.signatures[0]).toMatchObject({ accepted: false });
    expect(res.signatures[0].error).toContain('GS026');
    expect(res.confirmations).toBe(0);
  }, 60_000);

  it('an approval on chain counts without a signature', async () => {
    const wallet = viem.createWalletClient({ account: OWNER2, transport: viem.http(chain.url) });
    const approveTx = await wallet.writeContract({
      chain: null,
      address: safeA.address,
      abi: APPROVE_ABI,
      functionName: 'approveHash',
      args: [hash],
    });
    await viem.createPublicClient({ transport: viem.http(chain.url) }).waitForTransactionReceipt({ hash: approveTx });
    const head = await createChainReader(chain.url);

    const bare = await verifyBatch({ reader: head, safe: safeA, tx, safeTxHash: hash });
    const withSig = await verifyBatch({
      reader: head,
      safe: safeA,
      tx,
      safeTxHash: hash,
      blob: approvedSignature(OWNER2.address),
    });

    expect(bare.signatures).toEqual([]);
    expect(bare.approvedOnChain).toEqual([OWNER2.address]);
    expect(bare.confirmations).toBe(1);
    expect(withSig.signatures).toEqual([
      { safeTxHash: hash, signer: OWNER2.address, kind: 'approved', owner: true, accepted: true },
    ]);
  }, 60_000);

  it('an approved-hash signature of an owner who did not approve is refused with GS025', async () => {
    const res = await verify(approvedSignature(OWNER1.address));

    expect(res.signatures[0]).toMatchObject({ signer: OWNER1.address, kind: 'approved', owner: true, accepted: false });
    expect(res.signatures[0].error).toContain('GS025');
    expect(res.confirmations).toBe(0);
  }, 60_000);

  it("a contract owner's EIP-1271 signature is accepted", async () => {
    const safeB = await deploySafe(chain.url, {
      owners: [STRANGER.address],
      threshold: 1,
      fallbackHandler: SAFE_141_FALLBACK_HANDLER,
    });
    const safeCAddr = await deploySafe(chain.url, { owners: [safeB, OWNER0.address], threshold: 1, saltNonce: 1n });
    const head = await createChainReader(chain.url);
    const safeC = (await probeSafe(head, safeCAddr))!;
    const txC: SafeTx = { ...tx };
    const hashC = safeTxHashes({ chainId: CHAIN_ID, safe: safeCAddr, tx: txC }).safeTxHash;
    const encode = SAFE_ABI.find((f) => f.type === 'function' && f.name === 'encodeTransactionData') as viem.AbiFunction;
    const data = (await head.call(safeCAddr, encode, [
      txC.to,
      txC.value,
      txC.data,
      txC.operation,
      txC.safeTxGas,
      txC.baseGas,
      txC.gasPrice,
      txC.gasToken,
      txC.refundReceiver,
      txC.nonce,
    ])) as viem.Hex;
    const messageHash = await viem.createPublicClient({ transport: viem.http(chain.url) }).readContract({
      address: SAFE_141_FALLBACK_HANDLER,
      abi: HANDLER_ABI,
      functionName: 'getMessageHashForSafe',
      args: [safeB, data],
    });
    const inner = await STRANGER.sign({ hash: messageHash });

    const res = await verifyBatch({
      reader: head,
      safe: safeC,
      tx: txC,
      safeTxHash: hashC,
      blob: contractSignature(safeB, inner),
    });

    expect(res.signatures).toEqual([{ safeTxHash: hashC, signer: safeB, kind: 'contract', owner: true, accepted: true }]);
    expect(res.confirmations).toBe(1);
  }, 60_000);

  it('a contract signature whose data lies outside the blob is refused without a call to the oracle', async () => {
    const broken = viem.concat([
      viem.pad(OWNER0.address, { size: 32 }),
      viem.numberToHex(65, { size: 32 }),
      '0x00',
      viem.numberToHex(500, { size: 32 }),
      '0xabcd',
    ]);

    const res = await verify(broken);

    expect(res.signatures).toEqual([
      {
        safeTxHash: hash,
        signer: OWNER0.address,
        kind: 'contract',
        owner: true,
        accepted: false,
        error: 'contract signature data out of range',
      },
    ]);
    expect(res.confirmations).toBe(0);

    const beyond = viem.concat([viem.pad(OWNER0.address, { size: 32 }), viem.numberToHex(1000, { size: 32 }), '0x00']);
    const far = await verify(beyond);
    expect(far.signatures[0]).toMatchObject({ kind: 'contract', accepted: false });
    expect(far.signatures[0].error).toBe('contract signature data out of range');
  }, 60_000);

  it('splitSignatures reads signatures that sit before the dynamic part of a contract signature', async () => {
    const e = await sig0();
    const c = contractSignature(OWNER1.address, '0xaabb');
    // second slot is static (65 bytes), the dynamic part follows at offset 130 and the blob has no extra slot
    const blob = viem.concat([
      e,
      viem.pad(OWNER1.address, { size: 32 }),
      viem.numberToHex(130, { size: 32 }),
      '0x00',
      viem.slice(c, 65),
    ]);

    const parsed = await splitSignatures(hash, blob);

    expect(parsed.map((p) => [p.kind, p.signer])).toEqual([
      ['ecdsa', OWNER0.address],
      ['contract', OWNER1.address],
    ]);
    expect(parsed[1].single).toBe(c);
  });

  it('a signature that cannot be recovered has no signer and is refused', async () => {
    const zero = viem.concat([viem.pad('0x00', { size: 32 }), viem.pad('0x00', { size: 32 }), '0x1b']);

    const parsed = await splitSignatures(hash, zero);
    const res = await verify(zero);

    expect(parsed).toEqual([{ kind: 'ecdsa', signer: null, single: zero }]);
    expect(res.signatures).toEqual([
      { safeTxHash: hash, signer: null, kind: 'ecdsa', owner: false, accepted: false, error: expect.any(String) },
    ]);
    expect(res.confirmations).toBe(0);
  }, 60_000);

  it('a revert without a GS code gives its first line, cut at 120 characters', async () => {
    const reverting = (message: string): ChainReader => ({
      blockNumber: 1n,
      async call(_address, fn) {
        if (fn.name === 'checkNSignatures') throw new Error(message);
        return fn.name === 'approvedHashes' ? 0n : '0x';
      },
      async getCode() {
        return undefined;
      },
      async getTransaction() {
        throw new Error('unused');
      },
    });
    const run = (message: string) =>
      verifyBatch({
        reader: reverting(message),
        safe: safeA,
        tx,
        safeTxHash: hash,
        blob: approvedSignature(OWNER0.address),
      });

    const short = await run('boom\nsecond line');
    const long = await run('a'.repeat(200));

    expect(short.signatures[0].error).toBe('boom');
    expect(long.signatures[0].error).toBe(`${'a'.repeat(117)}...`);
  });

  it('a blob that cannot be cut into signatures is refused, naming the hash', async () => {
    const sig65 = viem.concat([viem.pad('0x01', { size: 32 }), viem.pad('0x02', { size: 32 }), '0x1b']);
    const contractAtZero = viem.concat([viem.pad(OWNER0.address, { size: 32 }), viem.pad('0x00', { size: 32 }), '0x00']);
    // two contract slots (static area 130 bytes); dynamic parts of 32 + 2 bytes each, 3 stray bytes between them
    const slot = (owner: viem.Address, s: number) =>
      viem.concat([viem.pad(owner, { size: 32 }), viem.numberToHex(s, { size: 32 }), '0x00']);
    const part = viem.concat([viem.numberToHex(2, { size: 32 }), '0xaabb']);
    const gapBlob = viem.concat([slot(OWNER0.address, 130), slot(OWNER1.address, 167), part, '0x000000', part]);
    const cases: [string, viem.Hex, string][] = [
      ['leftover after a signature', viem.concat([sig65, '0xdeadbeef']), '4 bytes'],
      ['a short blob', viem.pad('0x01', { size: 64 }), '64 bytes'],
      ['contract s inside the static area', viem.concat([contractAtZero, sig65]), 'inside the static area'],
      [
        'leftover after a dynamic part',
        viem.concat([contractSignature(OWNER0.address, '0xaabb'), '0x00']),
        '1 bytes at the end',
      ],
      ['a gap between dynamic parts', gapBlob, '3 bytes at offset 164 lie between dynamic parts'],
    ];

    for (const [, blob, fragment] of cases) {
      const err = await splitSignatures(hash, blob).then(
        () => new Error('resolved'),
        (e) => e as Error
      );
      expect(err.message).toContain(hash);
      expect(err.message).toContain(fragment);
    }
  });

  it('a signature with an unknown v has no signer', async () => {
    const odd = viem.concat([viem.pad('0x01', { size: 32 }), viem.pad('0x02', { size: 32 }), '0x09']);

    const parsed = await splitSignatures(hash, odd);

    expect(parsed).toEqual([{ kind: 'ecdsa', signer: null, single: odd }]);
  });

  it('one owner counts once', async () => {
    // a hash of its own, so that no approval of a sibling test counts here
    const txN: SafeTx = { ...tx, nonce: 5n };
    const hashN = safeTxHashes({ chainId: CHAIN_ID, safe: safeA.address, tx: txN }).safeTxHash;
    const e = await signSafeTx(OWNER0, { chainId: CHAIN_ID, safe: safeA.address, tx: txN });
    const wallet = viem.createWalletClient({ account: OWNER0, transport: viem.http(chain.url) });
    const approveTx = await wallet.writeContract({
      chain: null,
      address: safeA.address,
      abi: APPROVE_ABI,
      functionName: 'approveHash',
      args: [hashN],
    });
    await viem.createPublicClient({ transport: viem.http(chain.url) }).waitForTransactionReceipt({ hash: approveTx });
    const head = await createChainReader(chain.url);

    const res = await verifyBatch({ reader: head, safe: safeA, tx: txN, safeTxHash: hashN, blob: viem.concat([e, e]) });

    expect(res.signatures.map((r) => r.accepted)).toEqual([true, true]);
    expect(res.approvedOnChain).toEqual([OWNER0.address]);
    expect(res.confirmations).toBe(1);
  }, 60_000);

  it('a concatenated string and an array give the same rows', async () => {
    const a = await sig0();
    const b = await ethSignSafeTx(OWNER1, hash);
    const asString = path.join(tmp, 'string.json');
    const asArray = path.join(tmp, 'array.json');
    await fs.writeFile(asString, JSON.stringify({ [hash.toUpperCase().replace('0X', '0x')]: viem.concat([a, b]) }));
    await fs.writeFile(asArray, JSON.stringify({ [hash]: [a, b] }));

    const fromString = (await loadSignatures(asString)).get(hash);
    const fromArray = (await loadSignatures(asArray)).get(hash);

    expect(fromString).toBe(viem.concat([a, b]));
    expect(fromArray).toBe(fromString);
    expect(await verify(fromString)).toEqual(await verify(fromArray));
    expect((await verify(fromString)).signatures.map((r) => r.kind)).toEqual(['ecdsa', 'eth_sign']);
  }, 60_000);

  it('loadSignatures matches keys in any case and refuses bad input', async () => {
    const sig65 = viem.concat([viem.pad('0x01', { size: 32 }), viem.pad('0x02', { size: 32 }), '0x1b']);
    const contract = viem.concat([viem.pad('0x01', { size: 32 }), viem.pad('0x41', { size: 32 }), '0x00']);
    const upper = `0x${hash.slice(2).toUpperCase()}`;
    const write = async (name: string, content: string) => {
      const file = path.join(tmp, name);
      await fs.writeFile(file, content);
      return file;
    };

    const ok = await loadSignatures(await write('ok.json', JSON.stringify({ [upper]: sig65 })));
    expect([...ok.keys()]).toEqual([hash]);

    const cases: [string, string, string][] = [
      ['not-json.json', 'nope', 'not a JSON file'],
      ['short-key.json', JSON.stringify({ '0x1234': sig65 }), 'is not a 32-byte hex'],
      ['dup-key.json', JSON.stringify({ [hash]: sig65, [upper]: sig65 }), 'appears twice'],
      ['not-hex.json', JSON.stringify({ [hash]: 'zz' }), 'is not hex'],
      ['bad-item.json', JSON.stringify({ [hash]: [sig65, '0x1234'] }), 'item 1'],
      ['leftover.json', JSON.stringify({ [hash]: viem.concat([sig65, '0xdeadbeef']) }), '4 bytes'],
      ['contract-item.json', JSON.stringify({ [hash]: [contract] }), 'contract signature (v = 0)'],
    ];
    for (const [name, content, fragment] of cases) {
      const file = await write(name, content);
      const err = await loadSignatures(file).then(
        () => new Error('resolved'),
        (e) => e as Error
      );
      expect(err.message).toContain(file);
      expect(err.message).toContain(fragment);
    }
  });

  it('a transport error while checking is an error of the command', async () => {
    const failing: ChainReader = {
      blockNumber: 1n,
      async call(_address, fn) {
        if (fn.name === 'checkNSignatures') {
          throw Object.assign(new Error('connection reset'), { name: 'HttpRequestError' });
        }
        return fn.name === 'approvedHashes' ? 0n : '0x';
      },
      async getCode() {
        return undefined;
      },
      async getTransaction() {
        throw new Error('unused');
      },
    };

    const err = await verifyBatch({
      reader: failing,
      safe: safeA,
      tx,
      safeTxHash: hash,
      blob: approvedSignature(OWNER0.address),
    }).then(
      () => new Error('resolved'),
      (e) => e as Error
    );

    expect(err.name).toBe('HttpRequestError');
    expect(err.message).toBe('connection reset');
  });
});
