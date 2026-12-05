import * as viem from 'viem';
import { Finding } from '../rows';
import { CheckOutcome, Slot } from '../types';

// Builders of findings shared by rows.test and rows-link.test.

// checksummed: the report carries EIP-55 addresses; its lower-case form differs (…AA vs …aa)
export const ADDR = '0x00000000000000000000000000000000000000AA' as viem.Address;
export const NESTED = viem.getAddress('0x00000000000000000000000000000000000000bb');
export const LOWER = '0x00000000000000000000000000000000000000aa';
export const A = '0x1111111111111111111111111111111111111111' as viem.Address;
export const B = '0x2222222222222222222222222222222222222222' as viem.Address;
export const MEMBER = viem.getAddress('0x00000000000000000000000000000000000a11ce');

export const slotOf = (getter: string, address: viem.Address = ADDR, keys = '[]'): Slot => ({ address, getter, keys });
export const SLOT = slotOf('getX');
export const upperOf = (a: viem.Address) => a.toUpperCase().replace('0X', '0x') as viem.Address;

export type Over = Partial<CheckOutcome> & { rule?: string };
export const outcomeOf = (o: Over): { rule: string; outcome: CheckOutcome } => {
  const { rule, ...rest } = o;
  return {
    rule: rule ?? 'auto:equal',
    outcome: { status: 'in-sync', getter: 'getX', expected: '1', actual: '1', slot: SLOT, ...rest },
  };
};

export function declared(step: string, o: Over = {}): Finding {
  return { of: 'step', pkg: 'main', step, verdict: { status: 'checked', ...outcomeOf(o) } };
}

export function orphan(step: string, o: Over = {}): Finding {
  return { of: 'orphan', pkg: 'main', step, verdict: { status: 'checked', ...outcomeOf(o) } };
}

export const eq = (step: string, expected: string, actual: string, over: Over = {}) =>
  declared(step, {
    status: expected === actual ? 'in-sync' : 'drift',
    getter: 'getDelay',
    slot: slotOf('getDelay'),
    rule: 'auto:equal/1',
    expected: [expected],
    actual: [actual],
    ...over,
  });

export const member = (
  step: string,
  rule: 'auto:contains' | 'auto:notContains',
  m: viem.Address,
  chain: viem.Address[],
  over: Over = {}
) =>
  declared(step, {
    status: (rule === 'auto:contains') === chain.includes(m) ? 'in-sync' : 'drift',
    getter: 'getAllowlist',
    slot: slotOf('getAllowlist'),
    rule,
    expected: m,
    actual: chain,
    ...over,
  });
