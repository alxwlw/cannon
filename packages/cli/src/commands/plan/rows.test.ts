import * as viem from 'viem';
import { buildReport } from './report';
import { exitCodeOf, Finding, toRows } from './rows';
import { CheckOutcome, PendingChange, PlanReport, Slot, StepResult } from './types';

// checksummed: the report carries EIP-55 addresses; its lower-case form differs (…AA vs …aa)
const ADDR = '0x00000000000000000000000000000000000000AA' as viem.Address;
const NESTED = viem.getAddress('0x00000000000000000000000000000000000000bb');
const LOWER = '0x00000000000000000000000000000000000000aa';
const A = '0x1111111111111111111111111111111111111111' as viem.Address;
const B = '0x2222222222222222222222222222222222222222' as viem.Address;
const MEMBER = viem.getAddress('0x00000000000000000000000000000000000a11ce');

const slotOf = (getter: string, address: viem.Address = ADDR, keys = '[]'): Slot => ({ address, getter, keys });
const SLOT = slotOf('getX');
const upperOf = (a: viem.Address) => a.toUpperCase().replace('0X', '0x') as viem.Address;

type Over = Partial<CheckOutcome> & { rule?: string };
const outcomeOf = (o: Over): { rule: string; outcome: CheckOutcome } => {
  const { rule, ...rest } = o;
  return {
    rule: rule ?? 'auto:equal',
    outcome: { status: 'in-sync', getter: 'getX', expected: '1', actual: '1', slot: SLOT, ...rest },
  };
};

function declared(step: string, o: Over = {}): Finding {
  return { of: 'step', pkg: 'main', step, verdict: { status: 'checked', ...outcomeOf(o) } };
}

function orphan(step: string, o: Over = {}): Finding {
  return { of: 'orphan', pkg: 'main', step, verdict: { status: 'checked', ...outcomeOf(o) } };
}

const eq = (step: string, expected: string, actual: string, over: Over = {}) =>
  declared(step, {
    status: expected === actual ? 'in-sync' : 'drift',
    getter: 'getDelay',
    slot: slotOf('getDelay'),
    rule: 'auto:equal/1',
    expected: [expected],
    actual: [actual],
    ...over,
  });

const member = (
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

describe('toRows: one row per finding', () => {
  it('maps every verdict of a declared step to its row', () => {
    const rows = toRows([
      { of: 'step', pkg: 'root', step: 'invoke.a', verdict: { status: 'skipped' } },
      { of: 'step', pkg: 'root', step: 'invoke.b', verdict: { status: 'unchecked', detail: 'no derivable getter' } },
      { of: 'step', pkg: 'root', step: 'invoke.c', verdict: { status: 'error', detail: 'boom' } },
      { ...declared('invoke.d', { status: 'drift', expected: '1', actual: '2', detail: 'note' }), pkg: 'root' },
      {
        of: 'step',
        pkg: 'root',
        step: 'router.r',
        target: { name: 'R', address: ADDR },
        verdict: { status: 'code', comparison: { status: 'in-sync' }, expected: 10, actual: 10 },
      },
    ]);
    expect(rows).toEqual([
      { pkg: 'root', step: 'invoke.a', kind: 'invoke', status: 'skipped', order: 0 },
      { pkg: 'root', step: 'invoke.b', kind: 'invoke', status: 'unchecked', order: 1, detail: 'no derivable getter' },
      { pkg: 'root', step: 'invoke.c', kind: 'invoke', status: 'error', order: 2, detail: 'boom' },
      {
        pkg: 'root',
        step: 'invoke.d',
        kind: 'invoke',
        status: 'drift',
        order: 3,
        check: { rule: 'auto:equal', getter: 'getX', expected: '1', actual: '2' },
        slot: SLOT,
        detail: 'note',
      },
      {
        pkg: 'root',
        step: 'router.r',
        kind: 'router',
        status: 'in-sync',
        order: 4,
        target: { name: 'R', address: ADDR },
        check: { rule: 'code', getter: 'getCode', expected: 10, actual: 10 },
      },
    ]);
  });

  it('puts the keys of a row in the order of StepResult and leaves out the ones that are undefined', () => {
    const [row] = toRows([
      {
        of: 'step',
        pkg: 'root',
        step: 'invoke.a',
        call: { func: 'f', args: [1n] },
        target: { name: 'T', address: ADDR },
        verdict: { status: 'checked', ...outcomeOf({ detail: undefined }) },
      },
    ]);
    expect(Object.keys(row)).toEqual(['pkg', 'step', 'kind', 'status', 'order', 'target', 'call', 'check', 'slot']);
  });

  it('leaves out a key whose value is undefined, an explicit undefined too', () => {
    const [row] = toRows([
      { of: 'package', pkg: 'p', verdict: { status: 'error', detail: undefined as unknown as string } },
    ]);
    expect('detail' in row).toBe(false);
  });

  it('keeps the key order of StepResult on the rows linking adds or edits', () => {
    const keys = [
      'pkg',
      'step',
      'kind',
      'status',
      'order',
      'target',
      'call',
      'check',
      'slot',
      'orphan',
      'explainedBy',
      'detail',
    ];
    const inOrder = (r: StepResult) => keys.filter((k) => k in r);
    const writer = orphan('invoke.oldAdd', {
      slot: slotOf('getAllowlist'),
      rule: 'auto:contains',
      getter: 'getAllowlist',
      expected: B,
      actual: [A, B],
    });
    const list = toRows([member('invoke.addA', 'auto:contains', A, [A, B]), writer]).find((r) => r.kind === 'enumeration')!;
    expect(list.explainedBy).toBe('invoke.oldAdd');
    expect(Object.keys(list)).toEqual(inOrder(list));
    expect(Object.keys(list)).toEqual(['pkg', 'step', 'kind', 'status', 'order', 'check', 'slot', 'explainedBy', 'detail']);

    const same = orphan('invoke.old', {
      slot: slotOf('getDelay'),
      rule: 'auto:equal/1',
      getter: 'getDelay',
      expected: ['5'],
      actual: ['5'],
    });
    const [drift] = toRows([eq('invoke.setDelay', '0', '5', { detail: 'note' }), same]);
    expect(drift.explainedBy).toBe('invoke.old');
    expect(Object.keys(drift)).toEqual(inOrder(drift));
    expect(Object.keys(drift).slice(-2)).toEqual(['explainedBy', 'detail']);
  });

  it('takes kind from the step name, legacy names mapped', () => {
    const step = (name: string): Finding => ({ of: 'step', pkg: 'root', step: name, verdict: { status: 'skipped' } });
    const rows = toRows(['contract.x', 'provision.x', 'import.x', 'router.x', 'invoke.x'].map(step));
    expect(rows.map((r) => r.kind)).toEqual(['deploy', 'clone', 'pull', 'router', 'invoke']);
  });

  it('makes an orphan a row of status orphan with the verdict as its effect; a skipped orphan is just skipped', () => {
    const rows = toRows([
      { of: 'orphan', pkg: 'root', step: 'invoke.a', verdict: { status: 'unchecked' } },
      { of: 'orphan', pkg: 'root', step: 'invoke.b', verdict: { status: 'error', detail: 'bad' } },
      { ...orphan('invoke.c', { status: 'drift', expected: '1', actual: '2' }), pkg: 'root' },
      { of: 'orphan', pkg: 'root', step: 'invoke.d', verdict: { status: 'skipped' } },
    ]);
    expect(rows).toEqual([
      {
        pkg: 'root',
        step: 'invoke.a',
        kind: 'invoke',
        status: 'orphan',
        order: 0,
        orphan: { effect: 'unchecked', conflicting: false },
      },
      {
        pkg: 'root',
        step: 'invoke.b',
        kind: 'invoke',
        status: 'orphan',
        order: 1,
        orphan: { effect: 'error', conflicting: false },
        detail: 'bad',
      },
      {
        pkg: 'root',
        step: 'invoke.c',
        kind: 'invoke',
        status: 'orphan',
        order: 2,
        check: { rule: 'auto:equal', getter: 'getX', expected: '1', actual: '2' },
        slot: SLOT,
        orphan: { effect: 'drift', conflicting: false },
      },
      { pkg: 'root', step: 'invoke.d', kind: 'invoke', status: 'skipped', order: 3 },
    ]);
  });

  it('makes a package finding one (package) row of kind package', () => {
    expect(
      toRows([
        { of: 'package', pkg: 'root.sub', verdict: { status: 'error', detail: 'definition: bad' } },
        { of: 'package', pkg: 'root.other', verdict: { status: 'unchecked', detail: 'deployed on chain 1, not on 2' } },
      ])
    ).toEqual([
      { pkg: 'root.sub', step: '(package)', kind: 'package', status: 'error', order: 0, detail: 'definition: bad' },
      {
        pkg: 'root.other',
        step: '(package)',
        kind: 'package',
        status: 'unchecked',
        order: 1,
        detail: 'deployed on chain 1, not on 2',
      },
    ]);
  });

  it('checksums every address and keeps values in the canonical shape', () => {
    const lower = MEMBER.toLowerCase() as viem.Address;
    const rows = toRows([
      {
        of: 'step',
        pkg: 'root',
        step: 'invoke.m',
        target: { name: 'T', address: lower },
        call: { func: 'f', args: [5n, [6n], 'x'] },
        verdict: {
          status: 'checked',
          rule: 'hint:toString',
          outcome: {
            status: 'drift',
            getter: 'getMember',
            expected: [7n, lower],
            actual: { amount: 9n, who: lower, flags: [true] },
            slot: { address: lower, getter: 'getMember', keys: '["1"]' },
            detail: 'from the hint',
          },
        },
      },
    ]);
    expect(rows[0]).toEqual({
      pkg: 'root',
      step: 'invoke.m',
      kind: 'invoke',
      status: 'drift',
      order: 0,
      target: { name: 'T', address: MEMBER },
      call: { func: 'f', args: ['5', ['6'], 'x'] },
      check: {
        rule: 'hint:toString',
        getter: 'getMember',
        expected: ['7', MEMBER],
        actual: { amount: '9', who: MEMBER, flags: [true] },
      },
      slot: { address: MEMBER, getter: 'getMember', keys: '["1"]' },
      detail: 'from the hint',
    });
  });

  it('makes a hint outcome canonical where it enters: bigints as decimal strings, addresses checksummed', () => {
    const lower = MEMBER.toLowerCase() as viem.Address;
    const [row] = toRows([
      declared('invoke.h', {
        status: 'drift',
        rule: 'hint:toString',
        getter: 'getMember',
        expected: [7n, lower],
        actual: { amount: 9n, who: lower, flags: [true] },
        slot: { address: lower, getter: 'getMember', keys: '["1"]' },
      }),
    ]);
    expect(row.check).toEqual({
      rule: 'hint:toString',
      getter: 'getMember',
      expected: ['7', MEMBER],
      actual: { amount: '9', who: MEMBER, flags: [true] },
    });
    expect(row.slot).toEqual({ address: MEMBER, getter: 'getMember', keys: '["1"]' });
  });

  it('brings the lower case address of a built-in value to the form of a hint value', () => {
    const lower = MEMBER.toLowerCase() as viem.Address;
    const out = toRows([
      declared('invoke.a', { status: 'drift', expected: lower, actual: A }),
      declared('invoke.b', { rule: 'hint:setX', expected: MEMBER, actual: MEMBER }),
    ]);
    expect(out[0].check?.expected).toBe(MEMBER);
    expect(out[1].check?.expected).toBe(MEMBER);
  });

  it('takes a falsy slot of a hint outcome for no slot', () => {
    const [row] = toRows([declared('invoke.h', { rule: 'hint:h', slot: null as unknown as Slot })]);
    expect('slot' in row).toBe(false);
    expect(row.status).toBe('in-sync');
  });

  it('links a hint row whose slot address is lower case with a built-in row of the same slot', () => {
    const out = toRows([
      declared('invoke.a', { status: 'drift' }),
      declared('invoke.b', { rule: 'hint:setX', slot: { ...SLOT, address: SLOT.address.toLowerCase() as viem.Address } }),
    ]);
    expect(out.map((r) => r.status)).toEqual(['superseded', 'in-sync']);
    expect(out[1].slot?.address).toBe(SLOT.address);
  });

  it('numbers rows by position, the rows linking adds after them', () => {
    const rows = toRows([
      { of: 'package', pkg: 'main', verdict: { status: 'unchecked', detail: 'x' } },
      eq('invoke.setDelay', '5', '5'),
      orphan('invoke.old', { slot: slotOf('getValue'), getter: 'getValue' }),
      {
        of: 'enumeration',
        pkg: 'main',
        index: 0,
        returned: [
          { pkg: 'main', step: 'enum.a', kind: 'enumeration', status: 'in-sync', order: 77 },
          { pkg: 'main', step: 'enum.b', kind: 'enumeration', status: 'in-sync', order: 88 },
        ],
      },
      member('invoke.addA', 'auto:contains', A, [A, B]),
    ]);
    expect(rows.map((r) => [r.step, r.order])).toEqual([
      ['(package)', 0],
      ['invoke.setDelay', 1],
      ['invoke.old', 2],
      ['enum.a', 3],
      ['enum.b', 4],
      ['invoke.addA', 5],
      ['(enumeration)', 6],
    ]);
  });

  it('makes an enumeration that threw or returned no rows one (enumeration <i>) error row', () => {
    const rows = toRows([
      { of: 'enumeration', pkg: 'root', index: 0, threw: new Error('rate limited') },
      { of: 'enumeration', pkg: 'root', index: 1, returned: 'not rows' },
    ]);
    expect(rows).toEqual([
      { pkg: 'root', step: '(enumeration 0)', kind: 'enumeration', status: 'error', order: 0, detail: 'rate limited' },
      {
        pkg: 'root',
        step: '(enumeration 1)',
        kind: 'enumeration',
        status: 'error',
        order: 1,
        detail: 'an enumeration must return an array of rows',
      },
    ]);
  });

  it('turns a row an enumeration returned into a report row: kind enumeration, the package unless it names one', () => {
    const rows = toRows([
      {
        of: 'enumeration',
        pkg: 'root',
        index: 0,
        returned: [
          {
            step: 'enum.markets',
            status: 'drift',
            kind: 'enum',
            order: 7,
            explainedBy: 'x',
            extra: 1,
            orphan: { effect: 'drift', conflicting: true },
            target: { name: 'M', address: LOWER },
            check: { rule: 'enum:markets', getter: 'getMarkets', expected: [1n], actual: [1n, 2n] },
            detail: 'markets on chain not declared: 2',
          },
          { pkg: 'root.sub', step: 'enum.y', status: 'in-sync', slot: null, detail: '' },
          {
            step: 'enum.z',
            detail: 'z',
            status: 'unchecked',
            slot: { keys: '[]', getter: 'g', address: LOWER },
            call: { args: [2n], func: 'f' },
          },
        ],
      },
    ]);
    expect(rows).toEqual([
      {
        pkg: 'root',
        step: 'enum.markets',
        kind: 'enumeration',
        status: 'drift',
        order: 0,
        target: { name: 'M', address: viem.getAddress(LOWER) },
        check: { rule: 'enum:markets', getter: 'getMarkets', expected: ['1'], actual: ['1', '2'] },
        detail: 'markets on chain not declared: 2',
      },
      { pkg: 'root.sub', step: 'enum.y', kind: 'enumeration', status: 'in-sync', order: 1 },
      {
        pkg: 'root',
        step: 'enum.z',
        kind: 'enumeration',
        status: 'unchecked',
        order: 2,
        call: { func: 'f', args: ['2'] },
        slot: { address: viem.getAddress(LOWER), getter: 'g', keys: '[]' },
        detail: 'z',
      },
    ]);
    const order = [
      'pkg',
      'step',
      'kind',
      'status',
      'order',
      'target',
      'call',
      'check',
      'slot',
      'orphan',
      'explainedBy',
      'detail',
    ];
    for (const r of rows) {
      expect(Object.keys(r)).toEqual(order.filter((k) => k in r));
      expect(Object.values(r)).not.toContain(undefined);
    }
  });

  it('takes a falsy optional field of an enumeration row as absent: the default package, no such keys', () => {
    const returned = [
      { step: 'e', status: 'in-sync', pkg: 0, target: null, call: false, check: 0, slot: undefined, detail: 0 },
    ];
    expect(toRows([{ of: 'enumeration', pkg: 'root', index: 0, returned }])).toEqual([
      { pkg: 'root', step: 'e', kind: 'enumeration', status: 'in-sync', order: 0 },
    ]);
  });

  it.each([
    [[null], 'row 0 is not a report row: not an object'],
    [[[]], 'row 0 is not a report row: not an object'],
    [['row'], 'row 0 is not a report row: not an object'],
    [[{ status: 'drift' }], 'row 0 is not a report row: step must be a string'],
    [[{ step: 'a', status: 'orphan' }], 'row 0 is not a report row: status must be in-sync, drift, unchecked or error'],
    [[{ step: 'a', status: 'superseded' }], 'row 0 is not a report row: status must be in-sync, drift, unchecked or error'],
    [[{ step: 'a', status: 'drift', pkg: 1 }], 'row 0 is not a report row: pkg must be a string'],
    [
      [{ step: 'a', status: 'drift', target: { name: 'M' } }],
      'row 0 is not a report row: target must have string name and address',
    ],
    [
      [{ step: 'a', status: 'drift', call: { func: 'f' } }],
      'row 0 is not a report row: call must have a string func and an args array',
    ],
    [
      [{ step: 'a', status: 'drift', check: { rule: 'r' } }],
      'row 0 is not a report row: check must have string rule and getter',
    ],
    [
      [{ step: 'a', status: 'drift', slot: { address: ADDR, getter: 'g', keys: [] } }],
      'row 0 is not a report row: slot must have string address, getter and keys',
    ],
    [[{ step: 'a', status: 'drift', detail: 5 }], 'row 0 is not a report row: detail must be a string'],
    [[{ step: 'ok', status: 'in-sync' }, { step: 1 }], 'row 1 is not a report row: step must be a string'],
  ])('makes the whole enumeration one error row when a row is not a report row: %j', (returned, detail) => {
    expect(toRows([{ of: 'enumeration', pkg: 'root', index: 0, returned }])).toEqual([
      { pkg: 'root', step: '(enumeration 0)', kind: 'enumeration', status: 'error', order: 0, detail },
    ]);
  });

  it('keeps a row an enumeration returned out of linking: a declared drift on its slot stays drift', () => {
    const rows = toRows([
      eq('invoke.a', '1', '2', { slot: SLOT, getter: 'getX', rule: 'auto:equal', expected: '1', actual: '2' }),
      {
        of: 'enumeration',
        pkg: 'main',
        index: 0,
        returned: [
          {
            pkg: 'main',
            step: 'enum.x',
            kind: 'enumeration',
            status: 'in-sync',
            slot: SLOT,
            check: { rule: 'auto:equal', getter: 'getX', expected: '2', actual: '2' },
          },
        ],
      },
    ]);
    expect(rows[0].status).toBe('drift');
    expect(rows[1].status).toBe('in-sync');
    expect(exitCodeOf(buildReport({ pkg: 'root', chainId: 1, block: 1n, steps: rows, pending: [] }))).toBe(2);
  });

  it('puts a clone step at the place of its rows: a later parent step that writes the slot supersedes the clone drift', () => {
    const rows = toRows([{ ...eq('invoke.set', '1', '2'), pkg: 'root.sub' } as Finding, eq('invoke.later', '2', '2')]);
    expect(rows.map((r) => [r.status, r.order])).toEqual([
      ['superseded', 0],
      ['in-sync', 1],
    ]);
    expect(exitCodeOf(buildReport({ pkg: 'root', chainId: 1, block: 1n, steps: rows, pending: [] }))).toBe(0);
  });
});

describe('toRows: superseded slots', () => {
  it('turns an earlier drift into superseded, the latest row judges', () => {
    const out = toRows([eq('invoke.first', '0', '5'), eq('invoke.second', '5', '5')]);
    expect(out.map((r) => r.status)).toEqual(['superseded', 'in-sync']);
    expect(out.map((r) => r.step)).toEqual(['invoke.first', 'invoke.second']);
  });

  it('keeps the latest drift as drift', () => {
    const out = toRows([eq('invoke.first', '0', '5'), eq('invoke.second', '1', '5')]);
    expect(out.map((r) => r.status)).toEqual(['superseded', 'drift']);
  });

  it('does not touch an earlier in-sync row', () => {
    const out = toRows([eq('invoke.first', '5', '5'), eq('invoke.second', '1', '5')]);
    expect(out.map((r) => r.status)).toEqual(['in-sync', 'drift']);
  });

  it('compares slot addresses case-insensitively', () => {
    const out = toRows([
      eq('invoke.first', '0', '5', { slot: slotOf('getDelay', upperOf(ADDR)) }),
      eq('invoke.second', '5', '5'),
    ]);
    expect(out[0].status).toBe('superseded');
  });

  it('does not link rows with different keys or getters', () => {
    const out = toRows([
      eq('invoke.first', '0', '5', { slot: slotOf('getDelay', ADDR, '["1"]') }),
      eq('invoke.second', '5', '5'),
      eq('invoke.third', '0', '5', { slot: slotOf('getValue') }),
    ]);
    expect(out.map((r) => r.status)).toEqual(['drift', 'in-sync', 'drift']);
  });

  it('judges by position: the later finding judges', () => {
    const out = toRows([eq('invoke.late', '5', '5'), eq('invoke.early', '0', '5')]);
    expect(out.map((r) => r.status)).toEqual(['in-sync', 'drift']);
  });

  it('lets a later removeFrom supersede an earlier addTo of the same member', () => {
    const out = toRows([member('invoke.add', 'auto:contains', A, [B]), member('invoke.remove', 'auto:notContains', A, [B])]);
    expect(out.slice(0, 2).map((r) => r.status)).toEqual(['superseded', 'in-sync']);
  });

  it('lets a later addTo supersede an earlier removeFrom of the same member', () => {
    const out = toRows([
      member('invoke.remove', 'auto:notContains', A, [B, A]),
      member('invoke.add', 'auto:contains', A, [B, A]),
    ]);
    expect(out.slice(0, 2).map((r) => r.status)).toEqual(['superseded', 'in-sync']);
  });

  it('does not supersede adds of different members', () => {
    const out = toRows([member('invoke.addA', 'auto:contains', A, [B]), member('invoke.addB', 'auto:contains', B, [B])]);
    expect(out.slice(0, 2).map((r) => r.status)).toEqual(['drift', 'in-sync']);
  });

  it('never lets a contains row supersede an equal row on the same slot, in both directions', () => {
    const e = () => eq('invoke.eq', '0', '5', { slot: slotOf('getAllowlist') });
    const c = () => member('invoke.add', 'auto:contains', A, [B]);
    expect(toRows([e(), c()])[0].status).toBe('drift');
    expect(toRows([c(), e()])[1].status).toBe('drift');
    expect(toRows([c(), e()])[0].status).toBe('drift');
  });

  it('does not mutate its input', () => {
    const findings = [
      eq('invoke.first', '0', '5'),
      eq('invoke.second', '5', '5'),
      orphan('invoke.old', { expected: [1n, A], actual: { who: A } }),
      {
        ...declared('invoke.low', { slot: { ...slotOf('getLow'), address: ADDR.toLowerCase() as viem.Address } }),
        target: { name: 'T', address: ADDR.toLowerCase() },
      } as Finding,
      { ...member('invoke.addA', 'auto:contains', A, [A, B]), call: { func: 'f', args: [1n, [2n]] } } as Finding,
      {
        of: 'enumeration',
        pkg: 'main',
        index: 0,
        returned: [{ step: 'e', status: 'drift', check: { rule: 'r', getter: 'g', expected: 1n, actual: 2n } }],
      } as Finding,
    ];
    const show = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
    const snapshot = show(findings);
    toRows(findings);
    expect(show(findings)).toBe(snapshot);
  });
});

describe('toRows: orphans', () => {
  it('explains a declared drift by an orphan that wrote the live value', () => {
    const out = toRows([
      eq('invoke.setDelay', '0', '5'),
      orphan('invoke.old', {
        slot: slotOf('getDelay'),
        getter: 'getDelay',
        rule: 'auto:equal/1',
        expected: ['5'],
        actual: ['5'],
      }),
    ]);
    expect(out[0].status).toBe('drift');
    expect(out[0].explainedBy).toBe('invoke.old');
    expect(out[1].orphan).toEqual({ effect: 'in-sync', conflicting: true });
  });

  it('links hint rows whose values are bigints without throwing', () => {
    // a hint that returns read() results directly: bigints on both rows of one slot
    const S = slotOf('getDelay');
    const d = declared('invoke.setDelay', {
      status: 'drift',
      slot: S,
      rule: 'hint:setDelay',
      getter: 'getDelay',
      expected: 0n,
      actual: 7n,
    });
    const o = orphan('invoke.old', { slot: S, rule: 'hint:setDelay', getter: 'getDelay', expected: 7n, actual: 7n });
    const out = toRows([d, o]);
    expect(out[0].explainedBy).toBe('invoke.old');
    expect(out[1].orphan).toEqual({ effect: 'in-sync', conflicting: true });
    expect(JSON.parse(JSON.stringify(out))[0].check.actual).toBe('7');
  });

  it('links bigints and lower case addresses on a slot of a built-in check as equal values', () => {
    const lower = MEMBER.toLowerCase() as viem.Address;
    const S = slotOf('getOwner');
    const d = declared('invoke.setOwner', {
      status: 'drift',
      slot: S,
      getter: 'getOwner',
      expected: 0n,
      actual: [MEMBER, 3],
    });
    const o = orphan('invoke.old', {
      slot: S,
      rule: 'hint:setOwner',
      getter: 'getOwner',
      expected: [lower, 3],
      actual: [lower, 3],
    });
    const out = toRows([d, o]);
    expect(out[0].explainedBy).toBe('invoke.old');
    expect(out[1].orphan?.conflicting).toBe(true);
    expect(out[1].check?.expected).toEqual([MEMBER, 3]);
  });

  it('does not explain a drift when the orphan wrote another value', () => {
    const o = orphan('invoke.old', {
      slot: slotOf('getDelay'),
      rule: 'auto:equal/1',
      getter: 'getDelay',
      expected: ['7'],
      actual: ['5'],
    });
    const out = toRows([eq('invoke.setDelay', '0', '5'), o]);
    expect(out[0].explainedBy).toBeUndefined();
    expect(out[1].orphan?.conflicting).toBe(false);
  });

  it('does not link an orphan on another slot', () => {
    const o = orphan('invoke.old', {
      slot: slotOf('getValue'),
      rule: 'auto:equal/1',
      getter: 'getValue',
      expected: ['5'],
      actual: ['5'],
    });
    const out = toRows([eq('invoke.setDelay', '0', '5'), o]);
    expect(out[0].explainedBy).toBeUndefined();
    expect(out[1].orphan?.conflicting).toBe(false);
  });

  it('matches orphan slots case-insensitively', () => {
    const o = orphan('invoke.old', {
      slot: slotOf('getDelay', upperOf(ADDR)),
      rule: 'auto:equal/1',
      getter: 'getDelay',
      expected: ['5'],
      actual: ['5'],
    });
    const out = toRows([eq('invoke.setDelay', '0', '5'), o]);
    expect(out[0].explainedBy).toBe('invoke.old');
  });

  it('never marks var, setting, deploy, contract or router orphans conflicting', () => {
    const slotty = {
      slot: slotOf('getDelay'),
      rule: 'auto:equal/1',
      getter: 'getDelay',
      expected: ['5'],
      actual: ['5'],
    };
    const kinds = ['var.x', 'setting.s', 'deploy.y', 'contract.c', 'router.r'];
    const out = toRows([eq('invoke.setDelay', '0', '5'), ...kinds.map((k) => orphan(k, slotty))]);
    expect(out[0].explainedBy).toBeUndefined();
    expect(out.slice(1).map((r) => r.orphan?.conflicting)).toEqual([false, false, false, false, false]);
  });

  it('leaves a skipped orphan as skipped', () => {
    const s: StepResult = { pkg: 'main', step: 'invoke.old', kind: 'invoke', status: 'skipped', order: 0 };
    expect(toRows([{ of: 'orphan', pkg: 'main', step: 'invoke.old', verdict: { status: 'skipped' } }])).toEqual([s]);
  });
});

describe('toRows: enumerations', () => {
  it('adds a drift row for chain members nobody declared', () => {
    const out = toRows([
      { ...member('invoke.addA', 'auto:contains', A, [A, B]), target: { name: 'T', address: ADDR } } as Finding,
    ]);
    expect(out).toHaveLength(2);
    const e = out[1];
    expect(e).toMatchObject({
      target: { name: 'T', address: ADDR },
      pkg: 'main',
      step: '(enumeration)',
      kind: 'enumeration',
      status: 'drift',
      slot: slotOf('getAllowlist'),
      check: { rule: 'enum:contains', getter: 'getAllowlist', expected: [A], actual: [A, B] },
    });
    expect(e.detail).toContain('undeclared member(s)');
    expect(e.detail).toContain(B);
    expect(e.detail).not.toContain(A);
    expect(e.order).toBeGreaterThan(out[0].order);
    expect(e.explainedBy).toBeUndefined();
  });

  it('adds an in-sync row when every chain member is declared', () => {
    const out = toRows([
      member('invoke.addA', 'auto:contains', A, [A, B]),
      member('invoke.addB', 'auto:contains', B, [A, B]),
    ]);
    expect(out).toHaveLength(3);
    expect(out[2]).toMatchObject({
      step: '(enumeration)',
      kind: 'enumeration',
      status: 'in-sync',
      check: { rule: 'enum:contains', expected: [A, B], actual: [A, B] },
    });
  });

  it('puts the enumeration row after every existing row', () => {
    const out = toRows([member('invoke.addA', 'auto:contains', A, [A]), eq('invoke.setDelay', '5', '5')]);
    expect(out[2].step).toBe('(enumeration)');
    expect(out[2].order).toBe(2);
  });

  it('groups by slot, case-insensitively, and reports each list once', () => {
    const out = toRows([
      member('invoke.addA', 'auto:contains', A, [A, B]),
      member('invoke.addB', 'auto:contains', B, [A, B], { slot: slotOf('getAllowlist', upperOf(ADDR)) }),
    ]);
    expect(out.filter((r) => r.kind === 'enumeration')).toHaveLength(1);
    expect(out[2].status).toBe('in-sync');
  });

  it('ignores notContains rows and rows without a contains rule', () => {
    const out = toRows([member('invoke.rm', 'auto:notContains', A, [B]), eq('invoke.setDelay', '5', '5')]);
    expect(out.filter((r) => r.kind === 'enumeration')).toHaveLength(0);
  });

  it('explains the undeclared member by an orphan add and marks that orphan conflicting', () => {
    const o = orphan('invoke.oldAdd', {
      slot: slotOf('getAllowlist'),
      rule: 'auto:contains',
      getter: 'getAllowlist',
      expected: B,
      actual: [A, B],
    });
    const out = toRows([member('invoke.addA', 'auto:contains', A, [A, B]), o]);
    const e = out.find((r) => r.kind === 'enumeration')!;
    expect(e.status).toBe('drift');
    expect(e.explainedBy).toBe('invoke.oldAdd');
    expect(out[1].orphan).toEqual({ effect: 'in-sync', conflicting: true });
  });

  it('does not mark an orphan that added a declared member', () => {
    const o = orphan('invoke.oldAdd', {
      slot: slotOf('getAllowlist'),
      rule: 'auto:contains',
      getter: 'getAllowlist',
      expected: A,
      actual: [A],
    });
    const out = toRows([member('invoke.addA', 'auto:contains', A, [A]), o]);
    expect(out[1].orphan?.conflicting).toBe(false);
  });

  it('names an orphan once when two of its transactions add the same extra member', () => {
    const o = () =>
      orphan('invoke.oldAdd', {
        slot: slotOf('getAllowlist'),
        rule: 'auto:contains',
        getter: 'getAllowlist',
        expected: B,
        actual: [A, B],
      });
    const out = toRows([member('invoke.addA', 'auto:contains', A, [A, B]), o(), o()]);
    expect(out.filter((r) => r.orphan)).toHaveLength(2);
    expect(out.find((r) => r.kind === 'enumeration')?.explainedBy).toBe('invoke.oldAdd');
  });

  it('gives each list its own enumeration row with increasing order', () => {
    const second = slotOf('getAllowlist', NESTED);
    const out = toRows([
      member('invoke.addA', 'auto:contains', A, [A]),
      member('invoke.addB', 'auto:contains', B, [B], { slot: second }),
    ]);
    const enums = out.filter((r) => r.kind === 'enumeration');
    expect(enums.map((r) => r.slot?.address)).toEqual([ADDR, NESTED]);
    expect(enums[1].order).toBe(enums[0].order + 1);
    expect(enums[0].order).toBeGreaterThan(out[1].order);
  });

  it('treats a chain list that is not an array as empty', () => {
    const row = member('invoke.addA', 'auto:contains', A, [A], { actual: 'not a list' });
    const e = toRows([row])[1];
    expect(e.status).toBe('in-sync');
    expect(e.check?.actual).toEqual([]);
  });

  it('shows a non-string member as JSON in the detail', () => {
    const row = declared('invoke.addPair', {
      slot: slotOf('getPairs'),
      getter: 'getPairs',
      rule: 'auto:contains',
      expected: ['1', '2'],
      actual: [
        ['1', '2'],
        ['3', '4'],
      ],
    });
    const e = toRows([row])[1];
    expect(e.status).toBe('drift');
    expect(e.detail).toBe('undeclared member(s): ["3","4"]');
  });
});

describe('exitCodeOf', () => {
  const step = (over: Partial<StepResult> = {}): StepResult => ({
    pkg: 'demo:1.0.0',
    step: 'invoke.setup',
    kind: 'invoke',
    status: 'in-sync',
    order: 0,
    ...over,
  });
  const report = (steps: StepResult[] = [], pending: PendingChange[] = []): PlanReport =>
    buildReport({ pkg: 'demo:1.0.0', chainId: 31337, block: 123n, steps, pending });
  const orphanStep = (name: string, conflicting: boolean) =>
    step({ step: name, status: 'orphan', orphan: { effect: 'drift', conflicting } });

  it('is 0 without rows', () => {
    expect(exitCodeOf(report())).toBe(0);
  });

  it('is 2 for a drift step', () => {
    expect(exitCodeOf(report([step({ status: 'drift' })]))).toBe(2);
  });

  it('is 0 for a non-conflicting orphan only', () => {
    expect(exitCodeOf(report([orphanStep('o', false)]))).toBe(0);
  });

  it('is 2 for a conflicting orphan', () => {
    expect(exitCodeOf(report([orphanStep('o', true)]))).toBe(2);
  });

  it('is 0 for may-change only', () => {
    expect(exitCodeOf(report([], [{ step: 's', change: 'may-change' }]))).toBe(0);
  });

  it.each(['added', 'changed', 'removed'] as const)('is 2 for a %s pending change', (change) => {
    expect(exitCodeOf(report([], [{ step: 's', change }]))).toBe(2);
  });

  it('is 0 for unchecked, skipped, superseded, in-sync and error only', () => {
    const steps = (['unchecked', 'skipped', 'superseded', 'in-sync', 'error'] as const).map((status) => step({ status }));
    expect(exitCodeOf(report(steps))).toBe(0);
  });
});
