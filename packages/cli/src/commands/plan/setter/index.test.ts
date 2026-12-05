import * as viem from 'viem';
import { callKey, fakeReader } from '../__fixtures__/reader';
import { HintsModule } from '../hints';
import { CheckOutcome } from '../types';
import { checkSetter, SetterCall } from './index';

const ADDR = viem.getAddress('0x00000000000000000000000000000000000ac0de');
const MEMBER = viem.getAddress('0x00000000000000000000000000000000000a11ce');
const TARGET = { name: 'T', address: ADDR };

const abi = viem.parseAbi([
  'function toString(uint256 x)',
  'function setPair((uint256 a, bool b) p)',
  'function setMember(address m, bool on)',
]);
const OUTCOME: CheckOutcome = { status: 'in-sync', getter: 'g', expected: 1, actual: 1 };

const check = (over: Partial<SetterCall>, hints: HintsModule = {}, targetAbi: viem.Abi = abi) =>
  checkSetter(
    {
      step: 'invoke.x',
      target: { ...TARGET, abi: targetAbi },
      call: { func: 'toString', args: [1n] },
      events: {},
      ...over,
    },
    { reader: fakeReader(), hints }
  );
const verdictOf = async (over: Partial<SetterCall>, hints: HintsModule = {}) => (await check(over, hints)).verdict;

describe('checkSetter: the call it is given', () => {
  it('gives a hint the args the contract decoded, from rendered args and from call data alike', async () => {
    const seen: unknown[][] = [];
    const hints: HintsModule = {
      checks: {
        setMember: async (ctx) => {
          seen.push([...ctx.args]);
          return null;
        },
        setPair: async (ctx) => {
          seen.push([...ctx.args]);
          return null;
        },
      },
    };
    const rendered = await check({ call: { func: 'setMember', args: [MEMBER.toLowerCase(), true] } }, hints);
    const data = viem.encodeFunctionData({ abi, functionName: 'setMember', args: [MEMBER, true] });
    const decoded = await check({ call: { data } }, hints);
    await check({ call: { func: 'setPair', args: [['3', false]] } }, hints);

    expect(seen[0]).toEqual([MEMBER, true]);
    expect(seen[1]).toEqual([MEMBER, true]);
    expect(seen[2]).toEqual([{ a: 3n, b: false }]);
    expect(rendered.call).toEqual({ func: 'setMember', args: [MEMBER.toLowerCase(), true] });
    expect(decoded.call).toEqual({ func: 'setMember', args: [MEMBER, true] });
    expect(rendered.target).toEqual(TARGET);
    expect(decoded.target).toEqual(TARGET);
  });

  it('makes args viem cannot encode an error row with the call as stated', async () => {
    expect(await check({ call: { func: 'toString', args: ['three'] } })).toEqual({
      verdict: { status: 'error', detail: 'args: Cannot convert three to a BigInt' },
      target: TARGET,
      call: { func: 'toString', args: ['three'] },
    });
  });

  it('a func not in the ABI is an error row with the call as stated', async () => {
    expect(await check({ call: { func: 'nope', args: [1] } })).toEqual({
      verdict: { status: 'error', detail: 'setter nope not in ABI' },
      target: TARGET,
      call: { func: 'nope', args: [1] },
    });
  });

  it('picks an overloaded setter like build(): by full signature, else the first of that name', async () => {
    const overloaded = viem.parseAbi(['function setX(uint256 v)', 'function setX(uint256 v, address a)']);
    const arity: number[] = [];
    const hints: HintsModule = {
      checks: {
        setX: async (ctx) => {
          arity.push(ctx.setter.inputs.length);
          return null;
        },
      },
    };
    const run = (call: SetterCall['call']) => check({ call }, hints, overloaded);
    const full = await run({ func: 'setX(uint256,address)', args: [1n, MEMBER] });
    const bare = await run({ func: 'setX', args: [1n] });
    expect(arity).toEqual([2, 1]);
    expect(full.call).toEqual({ func: 'setX', args: [1n, MEMBER] });
    expect(bare.call).toEqual({ func: 'setX', args: [1n] });
  });

  it('finds the setter of call data whose selector is in upper-case hex', async () => {
    const data = viem.encodeFunctionData({ abi, functionName: 'setMember', args: [MEMBER, true] });
    const upper = `0x${data.slice(2, 10).toUpperCase()}${data.slice(10)}` as viem.Hex;
    expect(await check({ call: { data: upper } })).toMatchObject({
      target: TARGET,
      call: { func: 'setMember', args: [MEMBER, true] },
    });
  });

  it('makes call data it cannot decode an error row with its target, never a throw', async () => {
    expect(await check({ call: { data: '0xdeadbeef' } })).toEqual({
      verdict: { status: 'error', detail: 'cannot decode input 0xdeadbeef' },
      target: TARGET,
    });
    const selector = viem.toFunctionSelector(abi.find((f) => f.type === 'function' && f.name === 'toString')!);
    const short = await check({ call: { data: `${selector}00` } });
    expect(short.verdict).toMatchObject({ status: 'error' });
    expect((short.verdict as { detail: string }).detail.startsWith('input: ')).toBe(true);
    expect(short.target).toEqual(TARGET);
    expect('call' in short).toBe(false);
  });
});

describe('checkSetter', () => {
  it('never takes a hint from Object.prototype: a setter named toString with checks {} has no hint', async () => {
    expect(await verdictOf({}, { checks: {} })).toEqual({ status: 'unchecked', detail: 'no derivable getter' });
  });

  it('an own hint of that name is used', async () => {
    const verdict = await verdictOf({}, { checks: { toString: async (): Promise<CheckOutcome> => ({ ...OUTCOME }) } });
    expect(verdict).toEqual({
      status: 'checked',
      rule: 'hint:toString',
      outcome: OUTCOME,
    });
  });
});

describe('checkSetter: a hint that returns no check outcome', () => {
  const slotProblem = 'slot must have string address, getter and keys';
  it.each([
    ['{}', {}, 'status must be in-sync, drift or error'],
    ['true', true, 'not an object'],
    ['an array', [], 'not an object'],
    ['an unknown status', { status: 'ok', getter: 'g' }, 'status must be in-sync, drift or error'],
    ['no getter', { status: 'drift' }, 'getter must be a string'],
    ['an empty slot', { status: 'drift', getter: 'g', slot: {} }, slotProblem],
    [
      'a slot whose keys is not a string',
      { status: 'drift', getter: 'g', slot: { address: ADDR, getter: 'g', keys: [] } },
      slotProblem,
    ],
  ])('%s is an error row naming the problem', async (_label, returned, problem) => {
    const hint = async () => returned as unknown as CheckOutcome;
    expect(await verdictOf({}, { checks: { toString: hint } })).toEqual({
      status: 'error',
      detail: `hint toString: not a check outcome: ${problem}`,
    });
  });
});

describe('checkSetter: a hint outcome that is valid or falls through', () => {
  const run = (returned: unknown) => verdictOf({}, { checks: { toString: async () => returned as CheckOutcome } });

  it('status error is a valid outcome: the verdict is checked', async () => {
    expect(await run({ status: 'error', getter: 'g', expected: 1n, actual: 1n })).toEqual({
      status: 'checked',
      rule: 'hint:toString',
      outcome: { status: 'error', getter: 'g', expected: 1n, actual: 1n },
    });
  });

  it('a slot without address is an error row', async () => {
    expect(await run({ status: 'drift', getter: 'g', slot: { getter: 'g', keys: '[]' } })).toEqual({
      status: 'error',
      detail: 'hint toString: not a check outcome: slot must have string address, getter and keys',
    });
  });

  it('a slot without getter is an error row', async () => {
    expect(await run({ status: 'drift', getter: 'g', slot: { address: ADDR, keys: '[]' } })).toEqual({
      status: 'error',
      detail: 'hint toString: not a check outcome: slot must have string address, getter and keys',
    });
  });

  it('a falsy slot (false) is no slot: the verdict is checked', async () => {
    expect(await run({ status: 'in-sync', getter: 'g', expected: 1n, actual: 1n, slot: false })).toEqual({
      status: 'checked',
      rule: 'hint:toString',
      outcome: { status: 'in-sync', getter: 'g', expected: 1n, actual: 1n, slot: false },
    });
  });

  it('undefined falls through to the automatic rule, like null', async () => {
    expect(await run(undefined)).toEqual({ status: 'unchecked', detail: 'no derivable getter' });
  });
});

describe('checkSetter: a hint outcome with a null slot', () => {
  it('has no slot, as with undefined: the verdict is checked', async () => {
    const hint = async () =>
      ({ status: 'in-sync', getter: 'g', expected: 1n, actual: 1n, slot: null } as unknown as CheckOutcome);
    expect(await verdictOf({}, { checks: { toString: hint } })).toEqual({
      status: 'checked',
      rule: 'hint:toString',
      outcome: { status: 'in-sync', getter: 'g', expected: 1n, actual: 1n, slot: null },
    });
  });
});

describe('checkSetter: a hint cannot change the call', () => {
  const slotAbi = viem.parseAbi(['function setValue(uint256 v)', 'function getValue() view returns (uint256)']);

  it('a hint that mutates its args and has no opinion leaves the derived rule the original arg', async () => {
    const hints: HintsModule = {
      checks: {
        setValue: async (ctx) => {
          ctx.args[0] = 0n;
          ctx.args.push(99n);
          return null;
        },
      },
    };
    const reader = fakeReader({ values: { [callKey(ADDR, 'getValue', [])]: 5n } });
    const { verdict } = await checkSetter(
      { step: 'invoke.x', target: { ...TARGET, abi: slotAbi }, call: { func: 'setValue', args: [5n] }, events: {} },
      { reader, hints }
    );
    expect(verdict).toMatchObject({
      status: 'checked',
      rule: 'auto:equal/1',
      outcome: { status: 'in-sync', expected: ['5'], actual: ['5'] },
    });
  });
});
