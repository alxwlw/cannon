import * as viem from 'viem';
import { kindOf } from './kind';
import { ChainReader } from './read';
import { checkSetter, decodeArgs, SetterCall } from './setter';
import { CheckOutcome } from './types';

const ADDR = viem.getAddress('0x00000000000000000000000000000000000ac0de');
const MEMBER = viem.getAddress('0x00000000000000000000000000000000000a11ce');

const abi = viem.parseAbi([
  'function toString(uint256 x)',
  'function setPair((uint256 a, bool b) p)',
  'function setMember(address m, bool on)',
]);
const OUTCOME: CheckOutcome = { status: 'in-sync', getter: 'g', expected: 1, actual: 1 };
const fn = (name: string) => abi.find((f) => f.type === 'function' && f.name === name) as viem.AbiFunction;

const noReads: ChainReader = {
  blockNumber: 1n,
  call: () => Promise.reject(new Error('no reads in this test')),
  getCode: () => Promise.reject(new Error('no reads in this test')),
  getTransaction: () => Promise.reject(new Error('no reads in this test')),
};

const call = (over: Partial<SetterCall>): SetterCall => ({
  step: 'invoke.x',
  setter: fn('toString'),
  abi,
  address: ADDR,
  args: [1n],
  events: {},
  reader: noReads,
  hints: {},
  ...over,
});

describe('decodeArgs', () => {
  it('gives rendered args the shape the contract decoded: bigint, checksummed address, boolean, tuple object', () => {
    expect(decodeArgs(fn('setMember'), [MEMBER.toLowerCase(), true])).toEqual([MEMBER, true]);
    expect(decodeArgs(fn('setPair'), [['3', false]])).toEqual([{ a: 3n, b: false }]);
  });

  it('throws on args viem cannot encode', () => {
    expect(() => decodeArgs(fn('toString'), ['three'])).toThrow('Cannot convert three to a BigInt');
  });
});

describe('checkSetter', () => {
  it('never takes a hint from Object.prototype: a setter named toString with checks {} has no hint', async () => {
    expect(await checkSetter(call({ hints: { checks: {} } }))).toEqual({
      status: 'unchecked',
      detail: 'no derivable getter',
    });
  });

  it('an own hint of that name is used', async () => {
    const verdict = await checkSetter(
      call({ hints: { checks: { toString: async (): Promise<CheckOutcome> => ({ ...OUTCOME }) } } })
    );
    expect(verdict).toEqual({
      status: 'checked',
      rule: 'hint:toString',
      outcome: OUTCOME,
    });
  });
});

describe('checkSetter: a hint outcome where it enters', () => {
  it('is canonical: bigints as decimal strings, addresses and the slot address checksummed', async () => {
    const lower = MEMBER.toLowerCase() as viem.Address;
    const hint = async (): Promise<CheckOutcome> => ({
      status: 'drift',
      getter: 'getMember',
      expected: [7n, lower],
      actual: { amount: 9n, who: lower, flags: [true] },
      slot: { address: lower, getter: 'getMember', keys: '["1"]' },
      detail: 'from the hint',
    });
    expect(await checkSetter(call({ hints: { checks: { toString: hint } } }))).toEqual({
      status: 'checked',
      rule: 'hint:toString',
      outcome: {
        status: 'drift',
        getter: 'getMember',
        expected: ['7', MEMBER],
        actual: { amount: '9', who: MEMBER, flags: [true] },
        slot: { address: MEMBER, getter: 'getMember', keys: '["1"]' },
        detail: 'from the hint',
      },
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
    expect(await checkSetter(call({ hints: { checks: { toString: hint } } }))).toEqual({
      status: 'error',
      detail: `hint toString: not a check outcome: ${problem}`,
    });
  });
});

describe('checkSetter: a hint outcome that is valid or falls through', () => {
  const run = (returned: unknown) =>
    checkSetter(call({ hints: { checks: { toString: async () => returned as CheckOutcome } } }));

  it('status error is a valid outcome: the verdict is checked', async () => {
    expect(await run({ status: 'error', getter: 'g', expected: 1n, actual: 1n })).toEqual({
      status: 'checked',
      rule: 'hint:toString',
      outcome: { status: 'error', getter: 'g', expected: '1', actual: '1' },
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
      outcome: { status: 'in-sync', getter: 'g', expected: '1', actual: '1', slot: false },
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
    expect(await checkSetter(call({ hints: { checks: { toString: hint } } }))).toEqual({
      status: 'checked',
      rule: 'hint:toString',
      outcome: { status: 'in-sync', getter: 'g', expected: '1', actual: '1', slot: null },
    });
  });
});

describe('kindOf', () => {
  it('maps legacy action names and passes the rest through, prototype names included', () => {
    expect(['contract.a', 'provision.b', 'import.c', 'invoke.d', 'toString.e', 'constructor.f'].map(kindOf)).toEqual([
      'deploy',
      'clone',
      'pull',
      'invoke',
      'toString',
      'constructor',
    ]);
  });
});
