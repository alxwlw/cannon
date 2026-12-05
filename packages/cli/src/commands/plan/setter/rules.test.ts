import * as viem from 'viem';
import { checkSetter } from './index';
import { callKey, fakeReader } from '../__fixtures__/reader';
import { RecordedEvents } from '../types';

const ADDR = '0x00000000000000000000000000000000000000aa' as viem.Address;
const OWNER = '0x1111111111111111111111111111111111111111' as viem.Address;
const OTHER = '0x2222222222222222222222222222222222222222' as viem.Address;

const abi = viem.parseAbi([
  'function setValue(uint256 v)',
  'function getValue() view returns (uint256)',
  'function setDelay(uint256 d)',
  'function getDelay() view returns (uint256)',
  'function setLimit(uint128 id, uint256 v)',
  'function getLimit(uint128 id) view returns (uint256)',
  'function addToAllowlist(address a)',
  'function removeFromAllowlist(address a)',
  'function getAllowlist() view returns (address[])',
  'function nominateNewOwner(address n)',
  'function owner() view returns (address)',
  'function nominatedOwner() view returns (address)',
  'function setPair(uint256 a, uint256 b)',
  'function getPair() view returns (uint256 a, uint256 b)',
  'function setPairs(uint256[] a, uint256[] b)',
  'function getPairs() view returns (uint256[] a, uint256[] b)',
  'struct Cfg { address token; uint256 amount; }',
  'function configureThing(Cfg cfg)',
  'function getThingConfiguration(address token) view returns (Cfg)',
  'function createThing(uint256 a, uint256 b)',
  'function getThingA() view returns (uint256)',
  'function getThingB() view returns (uint256)',
  'function setAdmin(address a)',
  'function getAdmin() view returns (address)',
  'function setPaused(bool p)',
  'function getPaused() view returns (bool)',
]);
const ADMIN = '0x52908400098527886E0F7030069857D2E4169EE7' as viem.Address;
const show = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
const k = (name: string, args: unknown[] = []) => callKey(ADDR, name, args);
const NORMALIZED = 'normalized by contract (matches recorded event)';

/** One setter call through the entrance of the module, against a fake chain holding `values`. */
const rule = async (
  func: string,
  args: unknown[],
  o: { values?: Record<string, unknown>; events?: RecordedEvents; abi?: viem.Abi } = {}
) => {
  const reader = fakeReader({ values: o.values });
  const { verdict } = await checkSetter(
    {
      step: 'invoke.x',
      target: { name: 'T', address: ADDR, abi: o.abi ?? abi },
      call: { func, args },
      events: o.events ?? {},
    },
    { reader, hints: {} }
  );
  if (verdict.status !== 'checked') throw new Error(`not checked: ${show(verdict)}`);
  return { verdict, out: verdict.outcome, rule: verdict.rule, calls: reader.calls.map((c) => c.key) };
};

describe('setter rules through checkSetter', () => {
  it('equal: in-sync with a slot', async () => {
    const { out, rule: r } = await rule('setValue', [5n], { values: { [k('getValue')]: 5n } });
    expect(r).toBe('auto:equal/1');
    expect(out).toMatchObject({ status: 'in-sync', getter: 'getValue', expected: ['5'], actual: ['5'] });
  });

  it('equal: drift reports normalized expected and actual', async () => {
    const { out } = await rule('setValue', ['7'], { values: { [k('getValue')]: 9n } });
    expect(out).toMatchObject({ status: 'drift', expected: ['7'], actual: ['9'] });
  });

  it('equal: a recorded event arg with an upper case 0X prefix does not throw, the drift stays drift', async () => {
    const { out } = await rule('setValue', ['7'], {
      values: { [k('getValue')]: 9n },
      events: { Named: [{ args: ['0X52908400098527886E0F7030069857D2E4169EE7'] }] },
    });
    expect(out.status).toBe('drift');
  });

  it('slot carries the getter and the normalized key arguments', async () => {
    const { out, calls } = await rule('setLimit', [7n, 5n], { values: { [k('getLimit', [7n])]: 5n } });
    expect(out.slot).toEqual({ address: ADDR, getter: 'getLimit', keys: '["7"]' });
    expect(out.status).toBe('in-sync');
    expect(calls).toEqual([k('getLimit', [7n])]);
  });

  describe('contains and notContains', () => {
    it('contains: in-sync when the chain list is checksummed and the arg is lower-case; expected is the member', async () => {
      const chain = [viem.getAddress(OWNER), viem.getAddress(OTHER)];
      const { out, rule: r } = await rule('addToAllowlist', [OTHER.toLowerCase()], {
        values: { [k('getAllowlist')]: chain },
      });
      expect(r).toBe('auto:contains');
      expect(out.status).toBe('in-sync');
      expect(out.expected).toBe(viem.getAddress(OTHER));
      expect(out.actual).toEqual(chain);
    });

    it('notContains: drift while the member is still listed', async () => {
      const { out, rule: r } = await rule('removeFromAllowlist', [OWNER], { values: { [k('getAllowlist')]: [OWNER] } });
      expect(r).toBe('auto:notContains');
      expect(out).toMatchObject({ status: 'drift', expected: viem.getAddress(OWNER), actual: [viem.getAddress(OWNER)] });
    });

    it('notContains: in-sync once the member is gone', async () => {
      const { out } = await rule('removeFromAllowlist', [OWNER], { values: { [k('getAllowlist')]: [OTHER] } });
      expect(out.status).toBe('in-sync');
    });
  });

  describe('structKeyed', () => {
    it('struct argument given as an object', async () => {
      const { out, rule: r } = await rule('configureThing', [{ token: OWNER.toLowerCase(), amount: '42' }], {
        values: { [k('getThingConfiguration', [viem.getAddress(OWNER)])]: { token: viem.getAddress(OWNER), amount: 42n } },
      });
      expect(r).toBe('auto:equal/structKeyed');
      expect(out).toMatchObject({ status: 'in-sync', getter: 'getThingConfiguration' });
      expect(out.slot).toEqual({ address: ADDR, getter: 'getThingConfiguration', keys: show([viem.getAddress(OWNER)]) });
    });

    it('struct argument given as an array, drift on a wrong amount', async () => {
      const { out } = await rule('configureThing', [[OWNER, '42']], {
        values: { [k('getThingConfiguration', [viem.getAddress(OWNER)])]: [viem.getAddress(OWNER), 41n] },
      });
      expect(out.status).toBe('drift');
    });
  });

  describe('ownerOrNominated', () => {
    it('in-sync when only nominatedOwner matches', async () => {
      const { out, rule: r } = await rule('nominateNewOwner', [OTHER], {
        values: { [k('owner')]: OWNER, [k('nominatedOwner')]: OTHER },
      });
      expect(r).toBe('builtin:nominateNewOwner');
      expect(out).toMatchObject({ status: 'in-sync', getter: 'owner/nominatedOwner' });
    });

    it('drift when neither matches', async () => {
      const third = '0x3333333333333333333333333333333333333333';
      const { out } = await rule('nominateNewOwner', [third], {
        values: { [k('owner')]: OWNER, [k('nominatedOwner')]: OTHER },
      });
      expect(out.status).toBe('drift');
    });
  });

  describe('outputs', () => {
    it('on a multi-output getter compares position by position', async () => {
      const values = { [k('getPair')]: [1n, 2n] };
      const same = await rule('setPair', [1n, 2n], { values });
      expect(same.rule).toBe('auto:equal/name');
      expect(same.out.status).toBe('in-sync');
      expect((await rule('setPair', [1n, 3n], { values })).out.status).toBe('drift');
    });

    it('on arrays of arrays compares each array as a set', async () => {
      const { out } = await rule('setPairs', [[1n, 2n], [3n]], { values: { [k('getPairs')]: [[2n, 1n], [3n]] } });
      expect(out.status).toBe('in-sync');
    });
  });

  describe('fields', () => {
    it('in-sync when every part is, drift when one part drifts, no slot', async () => {
      const ok = await rule('createThing', [1n, 2n], { values: { [k('getThingA')]: 1n, [k('getThingB')]: 2n } });
      expect(ok.rule).toBe('auto:fields');
      expect(ok.out.status).toBe('in-sync');
      expect(ok.out.slot).toBeUndefined();
      expect(ok.out.getter).toBe('getThingA+getThingB');
      const bad = await rule('createThing', [1n, 2n], { values: { [k('getThingA')]: 1n, [k('getThingB')]: 3n } });
      expect(bad.out).toMatchObject({ status: 'drift', expected: [['1'], ['2']], actual: [['1'], ['3']] });
    });

    it('a part that errors with no drift makes the whole check an error', async () => {
      const { out } = await rule('createThing', [1n, 2n], { values: { [k('getThingA')]: 1n } });
      expect(out.status).toBe('error');
    });
  });

  describe('failed reads', () => {
    it('a throwing reader gives an error with the first line of the short message', async () => {
      const { out } = await rule('setValue', [1n]);
      expect(out).toMatchObject({ status: 'error', getter: 'getValue', detail: `reverted: ${k('getValue')}` });
    });

    it('an error without shortMessage uses the first line of the message', async () => {
      const { out } = await rule('setValue', [1n], { values: { [k('getValue')]: new Error('boom\nstack-ish') } });
      expect(out).toMatchObject({ status: 'error', detail: 'boom' });
    });
  });

  describe('normalization by contract', () => {
    const run = (events?: RecordedEvents, chain = 1n, recorded: unknown = 0) =>
      rule('setDelay', [recorded], { values: { [k('getDelay')]: chain }, events });

    it('recorded 0, chain 1, event carries 1n: in-sync', async () => {
      const { out } = await run({ DelaySet: [{ args: [1n] }] });
      expect(out).toMatchObject({ status: 'in-sync', detail: NORMALIZED });
    });

    it('event args recorded as strings match too', async () => {
      expect((await run({ DelaySet: [{ args: ['1'] }] })).out.status).toBe('in-sync');
    });

    it('an event that recorded an address in lower case explains a checksummed chain value', async () => {
      const values = { [k('getAdmin')]: ADMIN };
      const { out } = await rule('setAdmin', [OWNER], {
        values,
        events: { AdminSet: [{ args: [ADMIN.toLowerCase()] }] },
      });
      expect(out).toMatchObject({ status: 'in-sync', detail: NORMALIZED });
      expect((await rule('setAdmin', [OWNER], { values })).out.status).toBe('drift');
    });

    it('an event that recorded a flag as a string matches the typed chain value', async () => {
      const values = { [k('getPaused')]: true };
      const { out } = await rule('setPaused', [false], { values, events: { Paused: [{ args: ['true'] }] } });
      expect(out).toMatchObject({ status: 'in-sync', detail: NORMALIZED });
      expect((await rule('setPaused', [false], { values, events: { Paused: [{ args: ['false'] }] } })).out.status).toBe(
        'drift'
      );
    });

    it('stays drift when no event argument matches the chain value', async () => {
      expect((await run({ DelaySet: [{ args: [2n] }] })).out.status).toBe('drift');
    });

    it('stays drift without events', async () => {
      expect((await run(undefined)).out.status).toBe('drift');
      expect((await run({})).out.status).toBe('drift');
    });

    it('an in-sync result is not touched by events', async () => {
      const { out } = await run({ DelaySet: [{ args: [0n] }] }, 0n);
      expect(out.status).toBe('in-sync');
      expect(out.detail).toBeUndefined();
    });

    it('a single array event argument may match the actual value', async () => {
      const { out } = await rule('setPair', [1n, 2n], {
        values: { [k('getPair')]: [1n, 9n] },
        events: { PairSet: [{ args: [[1n, 9n]] }] },
      });
      expect(out.status).toBe('in-sync');
    });

    it('fields: each part is normalized on its own', async () => {
      const { out } = await rule('createThing', [0n, 2n], {
        values: { [k('getThingA')]: 1n, [k('getThingB')]: 2n },
        events: { Created: [{ args: ['1'] }] },
      });
      expect(out).toMatchObject({ status: 'in-sync', detail: NORMALIZED });
    });

    describe('only the last argument of an event, and never a key argument', () => {
      // setLimit(7, 5): 7 is the key, 5 the value; the chain holds `chain` for key 7
      const limit = async (chain: bigint, args: unknown[]) =>
        (await rule('setLimit', ['7', '5'], { values: { [k('getLimit', [7n])]: chain }, events: { LimitSet: [{ args }] } }))
          .out;

      it('a key-plus-new-value event explains the live value', async () => {
        expect(await limit(1n, ['7', '1'])).toMatchObject({ status: 'in-sync', detail: NORMALIZED, actual: ['1'] });
      });

      it('an event arg that only equals the key does not', async () => {
        expect((await limit(7n, ['7', '5'])).status).toBe('drift');
      });

      it('an earlier argument (an old value) does not', async () => {
        expect((await limit(3n, ['7', '3', '5'])).status).toBe('drift');
      });

      it('a last argument equal to the key does not, nor a one-arg event that is the key', async () => {
        expect((await limit(7n, ['5', '7'])).status).toBe('drift');
        expect((await limit(7n, ['7'])).status).toBe('drift');
      });
    });

    it('a whole args tuple may match the actual value', async () => {
      const { out } = await rule('setPair', [1n, 2n], {
        values: { [k('getPair')]: [1n, 9n] },
        events: { PairSet: [{ args: ['1', '9'] }] },
      });
      expect(out.status).toBe('in-sync');
    });
  });

  describe('tuple getters', () => {
    const tupleAbi = viem.parseAbi([
      'struct P { uint256 a; address b; }',
      'function setOut(uint128 id, uint256 a, address b)',
      'function getOut(uint128 id) view returns (P)',
      'function setIn(uint128 id, P p)',
      'function getIn(uint128 id) view returns (uint256, address)',
    ]);
    const B = viem.getAddress(OWNER);
    const C = viem.getAddress(OTHER);

    it('tupleOut: in-sync when the returned struct holds the written values', async () => {
      const { out, rule: r } = await rule('setOut', [3n, 12n, OWNER.toLowerCase()], {
        abi: tupleAbi,
        values: { [k('getOut', [3n])]: { a: 12n, b: B } },
      });
      expect(r).toBe('auto:equal/tupleOut');
      expect(out).toMatchObject({ status: 'in-sync', expected: ['12', B], actual: ['12', B] });
      expect(out.slot).toEqual({ address: ADDR, getter: 'getOut', keys: '["3"]' });
    });

    it('tupleOut: drift reports normalized expected and actual', async () => {
      const { out } = await rule('setOut', [3n, 12n, OWNER], { abi: tupleAbi, values: { [k('getOut', [3n])]: [13n, C] } });
      expect(out).toMatchObject({ status: 'drift', expected: ['12', B], actual: ['13', C] });
    });

    it('tupleIn: in-sync when the returned values are the written struct', async () => {
      const { out, rule: r } = await rule('setIn', [3n, { a: '12', b: OWNER.toLowerCase() }], {
        abi: tupleAbi,
        values: { [k('getIn', [3n])]: [12n, B] },
      });
      expect(r).toBe('auto:equal/tupleIn');
      expect(out).toMatchObject({ status: 'in-sync', expected: ['12', B], actual: ['12', B] });
    });

    it('tupleIn: drift reports normalized expected and actual', async () => {
      const { out } = await rule('setIn', [3n, [12n, OWNER]], { abi: tupleAbi, values: { [k('getIn', [3n])]: [12n, C] } });
      expect(out).toMatchObject({ status: 'drift', expected: ['12', B], actual: ['12', C] });
    });
  });
});
