import * as viem from 'viem';
import { compareCode } from './bytecode';

const byte = (b: number, n = 1) => b.toString(16).padStart(2, '0').repeat(n);
// CBOR-style tail: `metaLen` bytes of metadata followed by its 2-byte length
const meta = (fill: number, metaLen = 4) => byte(fill, metaLen) + metaLen.toString(16).padStart(4, '0');
const hex = (body: string, tail: string) => `0x${body}${tail}` as viem.Hex;
const PLACEHOLDER = `__$${'ab'.repeat(17)}$__`; // 40 chars = 20 bytes

const BODY = byte(0x60, 100);
const withRange = (body: string, startByte: number, len: number, fill: number) =>
  body.slice(0, startByte * 2) + byte(fill, len) + body.slice((startByte + len) * 2);

describe('compareCode', () => {
  it('is in-sync when only the metadata tails differ', () => {
    const r = compareCode(hex(BODY, meta(0x11)), hex(BODY, meta(0x22, 6)));
    expect(r).toEqual({ status: 'in-sync' });
  });

  it('normalizes case and the 0x prefix', () => {
    const r = compareCode(`0x${(BODY + meta(0xab)).toUpperCase()}` as viem.Hex, BODY + meta(0xab));
    expect(r).toEqual({ status: 'in-sync' });
  });

  // the artifact's immutable slot: PUSH32 (0x7f) at startByte - 1, then 32 zero bytes
  const slotAt = (body: string, startByte: number) =>
    withRange(withRange(body, startByte - 1, 1, 0x7f), startByte, 32, 0x00);

  it('tolerates a difference inside a zero PUSH32 slot of the artifact and says so', () => {
    const exp = slotAt(BODY, 10);
    const r = compareCode(hex(withRange(exp, 10, 32, 0xff), meta(0x11)), hex(exp, meta(0x11)));
    expect(r).toEqual({ status: 'in-sync', detail: 'equal modulo 1 immutable slot(s)' });
  });

  it('counts slots, not differing ranges: an address in a slot splits its difference into pieces', () => {
    const exp = slotAt(slotAt(BODY, 10), 50);
    const onchain = withRange(withRange(withRange(exp, 22, 4, 0xff), 30, 4, 0xee), 60, 4, 0xdd);
    const r = compareCode(hex(onchain, meta(0x11)), hex(exp, meta(0x11)));
    expect(r).toEqual({ status: 'in-sync', detail: 'equal modulo 2 immutable slot(s)' });
  });

  it('two immutables back to back are two slots', () => {
    const exp = slotAt(slotAt(BODY, 10), 43); // 7f at 9, zeros 10..41, 7f at 42, zeros 43..74
    const r = compareCode(hex(withRange(withRange(exp, 10, 32, 0xff), 43, 32, 0xee), meta(0x11)), hex(exp, meta(0x11)));
    expect(r).toEqual({ status: 'in-sync', detail: 'equal modulo 2 immutable slot(s)' });
  });

  it('is drift for a changed constant: a small difference where the artifact has no zero PUSH32 slot', () => {
    // PUSH2 0x1234 in the artifact, PUSH2 0x1235 on chain
    const exp = withRange(withRange(withRange(BODY, 20, 1, 0x61), 21, 1, 0x12), 22, 1, 0x34);
    const r = compareCode(hex(withRange(exp, 22, 1, 0x35), meta(0x11)), hex(exp, meta(0x11)));
    expect(r).toEqual({ status: 'drift', detail: '1 differing range(s) outside PUSH32 immutable slots, first at byte 22' });
  });

  it('is drift when the zero window is not preceded by PUSH32', () => {
    const exp = withRange(BODY, 10, 32, 0x00); // byte 9 is 0x60 (PUSH1)
    const r = compareCode(hex(withRange(exp, 10, 32, 0xff), meta(0x11)), hex(exp, meta(0x11)));
    expect(r.status).toBe('drift');
  });

  it('is drift when a difference starts before the slot', () => {
    const exp = slotAt(BODY, 10); // slot 10..41
    const r = compareCode(hex(withRange(exp, 6, 8, 0xff), meta(0x11)), hex(exp, meta(0x11)));
    expect(r).toEqual({ status: 'drift', detail: '1 differing range(s) outside PUSH32 immutable slots, first at byte 6' });
  });

  it('is drift when a difference runs past the end of the slot', () => {
    const exp = slotAt(BODY, 10); // slot 10..41
    const r = compareCode(hex(withRange(exp, 40, 4, 0xff), meta(0x11)), hex(exp, meta(0x11)));
    expect(r).toEqual({ status: 'drift', detail: '1 differing range(s) outside PUSH32 immutable slots, first at byte 40' });
  });

  it('is in-sync with no tolerance detail when immutableRanges cover the difference', () => {
    const r = compareCode(hex(withRange(BODY, 10, 32, 0xff), meta(0x11)), hex(BODY, meta(0x11)), [
      { start: 10, length: 32 },
    ]);
    expect(r).toEqual({ status: 'in-sync' });
  });

  it('is drift for a 33-byte differing range', () => {
    const r = compareCode(hex(withRange(BODY, 10, 33, 0xff), meta(0x11)), hex(BODY, meta(0x11)));
    expect(r.status).toBe('drift');
    expect(r.detail).toMatch(/outside PUSH32 immutable slots, first at byte 10/);
  });

  it('is drift for a 33-byte range even when immutableRanges cover its first 32 bytes', () => {
    const r = compareCode(hex(withRange(BODY, 10, 33, 0xff), meta(0x11)), hex(BODY, meta(0x11)), [
      { start: 10, length: 32 },
    ]);
    expect(r.status).toBe('drift');
  });

  it('is drift for a small difference outside the given immutableRanges (no tolerance heuristic)', () => {
    const r = compareCode(hex(withRange(withRange(BODY, 10, 32, 0xff), 60, 1, 0xee), meta(0x11)), hex(BODY, meta(0x11)), [
      { start: 10, length: 32 },
    ]);
    expect(r.status).toBe('drift');
    expect(r.detail).toMatch(/1 differing range/);
  });

  it('is drift on a length mismatch', () => {
    const r = compareCode(hex(BODY + byte(0x60, 2), meta(0x11)), hex(BODY, meta(0x11)));
    expect(r.status).toBe('drift');
    expect(r.detail).toMatch(/102.*100/);
  });

  it.each([undefined, '0x', '' as viem.Hex])('is drift with "no code at address" for onchain %p', (onchain) => {
    expect(compareCode(onchain as viem.Hex | undefined, hex(BODY, meta(0x11)))).toEqual({
      status: 'drift',
      detail: 'no code at address',
    });
  });

  it('is unchecked with "no artifact" when expected is missing', () => {
    expect(compareCode(hex(BODY, meta(0x11)), undefined)).toEqual({ status: 'unchecked', detail: 'no artifact' });
    expect(compareCode(hex(BODY, meta(0x11)), '')).toEqual({ status: 'unchecked', detail: 'no artifact' });
    expect(compareCode(hex(BODY, meta(0x11)), '0x')).toEqual({ status: 'unchecked', detail: 'no artifact' });
  });

  it('checks empty onchain code before the missing artifact', () => {
    expect(compareCode('0x', undefined)).toEqual({ status: 'drift', detail: 'no code at address' });
    expect(compareCode(undefined, undefined)).toEqual({ status: 'drift', detail: 'no code at address' });
  });

  describe('differences at the very end of the code', () => {
    const tail = (n: number) => withRange(BODY, 100 - n, n, 0xff);

    it('is drift for a 33-byte difference reaching the last byte', () => {
      const r = compareCode(hex(tail(33), meta(0x11)), hex(BODY, meta(0x11)));
      expect(r.status).toBe('drift');
      expect(r.detail).toMatch(/outside PUSH32 immutable slots, first at byte 67/);
    });

    it('a slot that ends with the last byte of the code is a slot', () => {
      const exp = slotAt(BODY, 68); // zeros 68..99
      const r = compareCode(hex(withRange(exp, 99, 1, 0xff), meta(0x11)), hex(exp, meta(0x11)));
      expect(r).toEqual({ status: 'in-sync', detail: 'equal modulo 1 immutable slot(s)' });
    });

    it('is drift for 1 byte at the end where the artifact has no slot', () => {
      const r = compareCode(hex(tail(1), meta(0x11)), hex(BODY, meta(0x11)));
      expect(r.status).toBe('drift');
      expect(r.detail).toMatch(/first at byte 99/);
    });

    it('is drift for a 1-byte difference in the last byte outside the given immutableRanges', () => {
      const r = compareCode(hex(tail(1), meta(0x11)), hex(BODY, meta(0x11)), [{ start: 10, length: 32 }]);
      expect(r.status).toBe('drift');
      expect(r.detail).toMatch(/first at byte 99/);
    });
  });

  describe('code without a metadata tail', () => {
    it('does not strip anything when the last 2 bytes are 0000', () => {
      const r = compareCode(hex(BODY, '0000'), hex(BODY + byte(0x60), '0000'));
      expect(r).toEqual({ status: 'drift', detail: 'length 102 vs expected 103 bytes' });
    });

    it('does not strip anything when the encoded length exceeds the code', () => {
      const r = compareCode(hex(withRange(BODY, 10, 33, 0xff), 'ffff'), hex(BODY, 'ffff'));
      expect(r.status).toBe('drift');
      expect(r.detail).toMatch(/outside PUSH32 immutable slots, first at byte 10/);
    });
  });

  describe('library link placeholders', () => {
    const expectedWithLink = (after: string) => BODY.slice(0, 20) + PLACEHOLDER + after + BODY.slice(20 + 40 + after.length);
    const linkedOnchain = (after: string) => BODY.slice(0, 20) + byte(0xcd, 20) + after + BODY.slice(20 + 40 + after.length);

    const L_PLACEHOLDER = '__$4c16fbf014d6086bcf3dd554e2b0eab296$__'; // first 17 bytes of keccak256 of the library name "<file>:L" (file A.sol under src)
    const RECORDED = '0x00000000000000000000000000000000000000cd';
    const OTHER = '0x00000000000000000000000000000000000000ee';
    const libs = (address: string) => ({ 'src/A.sol': { L: address } });
    // the artifact links L at `start`; on chain `address` sits there
    const linkedAt = (body: string, start: number) => body.slice(0, start * 2) + L_PLACEHOLDER + body.slice(start * 2 + 40);
    const addressAt = (body: string, start: number, address: string) =>
      body.slice(0, start * 2) + address.slice(2) + body.slice(start * 2 + 40);

    it('is drift when the library linked on chain is not the one in the record', () => {
      const r = compareCode(
        hex(addressAt(BODY, 30, OTHER), meta(0x11)),
        hex(linkedAt(BODY, 30), meta(0x11)),
        undefined,
        libs(RECORDED)
      );
      expect(r).toEqual({
        status: 'drift',
        detail:
          `1 library link(s) differ from the record, first src/A.sol:L at byte 30: ${viem.getAddress(OTHER)} on chain, ` +
          `${viem.getAddress(RECORDED)} in the record`,
      });
    });

    it('is in-sync when the linked address matches the record, in any case', () => {
      const r = compareCode(
        hex(addressAt(BODY, 30, RECORDED), meta(0x11)),
        hex(linkedAt(BODY, 30), meta(0x11)),
        undefined,
        libs(RECORDED.toUpperCase().replace('0X', '0x'))
      );
      expect(r).toEqual({ status: 'in-sync' });
    });

    it('keeps the mask and says so when the record has no address for the placeholder', () => {
      const r = compareCode(hex(addressAt(BODY, 30, OTHER), meta(0x11)), hex(linkedAt(BODY, 30), meta(0x11)), undefined, {});
      expect(r).toEqual({ status: 'in-sync', detail: '1 library link(s) not in the record, not compared' });
    });

    it('checks every link of a library, also one next to an immutable slot', () => {
      // L at 10..29, PUSH32 at 30 and its slot 31..62, L again at 70..89
      const exp = linkedAt(withRange(withRange(linkedAt(BODY, 10), 30, 1, 0x7f), 31, 32, 0x00), 70);
      const good = addressAt(withRange(addressAt(BODY, 10, RECORDED), 30, 1, 0x7f), 70, RECORDED);
      expect(compareCode(hex(good, meta(0x11)), hex(exp, meta(0x11)), undefined, libs(RECORDED))).toEqual({
        status: 'in-sync',
        detail: 'equal modulo 1 immutable slot(s)',
      });
      const bad = addressAt(good, 70, OTHER);
      expect(compareCode(hex(bad, meta(0x11)), hex(exp, meta(0x11)), undefined, libs(RECORDED)).detail).toMatch(
        /^1 library link\(s\) differ from the record, first src\/A\.sol:L at byte 70:/
      );
    });

    it('counts the differing links and names the first one, whichever links differ', () => {
      const exp = linkedAt(linkedAt(BODY, 10), 70);
      const both = (a: string, b: string) => addressAt(addressAt(BODY, 10, a), 70, b);
      const run = (onchain: string) =>
        compareCode(hex(onchain, meta(0x11)), hex(exp, meta(0x11)), undefined, libs(RECORDED));
      const differ = (n: number, at: number, on: string) =>
        `${n} library link(s) differ from the record, first src/A.sol:L at byte ${at}: ${viem.getAddress(on)} on chain, ` +
        `${viem.getAddress(RECORDED)} in the record`;
      expect(run(both(OTHER, RECORDED))).toEqual({ status: 'drift', detail: differ(1, 10, OTHER) });
      expect(run(both(OTHER, OTHER))).toEqual({ status: 'drift', detail: differ(2, 10, OTHER) });
    });

    it('joins the immutable and the unrecorded-link parts', () => {
      const exp = withRange(withRange(expectedWithLink(''), 70, 1, 0x7f), 71, 32, 0x00);
      const onchain = withRange(withRange(linkedOnchain(''), 70, 1, 0x7f), 71, 32, 0xff);
      expect(compareCode(hex(onchain, meta(0x11)), hex(exp, meta(0x11)), undefined, {})).toEqual({
        status: 'in-sync',
        detail: 'equal modulo 1 immutable slot(s); 1 library link(s) not in the record, not compared',
      });
    });

    it('masks the placeholder when immutableRanges are given', () => {
      const r = compareCode(hex(linkedOnchain(''), meta(0x11)), hex(expectedWithLink(''), meta(0x11)), []);
      expect(r).toEqual({ status: 'in-sync', detail: '1 library link(s) not in the record, not compared' });
    });

    it('still flags a difference elsewhere when immutableRanges are given alongside a placeholder', () => {
      const bad = linkedOnchain('').slice(0, 120) + byte(0xee) + linkedOnchain('').slice(122);
      const r = compareCode(hex(bad, meta(0x11)), hex(expectedWithLink(''), meta(0x11)), []);
      expect(r.status).toBe('drift');
    });

    it('does not merge the link slot into an adjacent immutable range', () => {
      // 20-byte link directly followed by a 32-byte immutable: 52 contiguous bytes differ,
      // yet each part is legitimate
      const imm = byte(0x7f) + byte(0xff, 32);
      const onchain = linkedOnchain(imm);
      const expected = expectedWithLink(byte(0x7f) + byte(0x00, 32));
      const r = compareCode(hex(onchain, meta(0x11)), hex(expected, meta(0x11)));
      expect(r.status).toBe('in-sync');
      expect(r.detail).toMatch(/1 immutable/);
    });

    it('matches uppercase placeholder hex', () => {
      const r = compareCode(
        hex(linkedOnchain(''), meta(0x11)),
        hex(expectedWithLink('').replace(PLACEHOLDER, PLACEHOLDER.toUpperCase()), meta(0x11)),
        []
      );
      expect(r).toEqual({ status: 'in-sync', detail: '1 library link(s) not in the record, not compared' });
    });
  });
});
