import * as viem from 'viem';
import { buildReport } from './report';
import { exitCodeOf, Finding, toRows } from './rows';
import { PendingChange, PlanReport, Slot, StepResult } from './types';
import { batch, safeReport, signature } from './__fixtures__/safe-report';
import { declared, eq, member, orphan, outcomeOf, slotOf, ADDR, LOWER, A, B, MEMBER, SLOT } from './__fixtures__/findings';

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
        call: { func: 'f', args: [5n, [6n], 'x', lower, '0xABCD'] },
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
      call: { func: 'f', args: ['5', ['6'], 'x', MEMBER, '0xabcd'] },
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

describe('toRows: a call arg with an upper case 0X prefix', () => {
  it('keeps the status of the step, it is not a report form error', () => {
    const zx = '0X52908400098527886E0F7030069857D2E4169EE7';
    const rows = toRows([
      {
        of: 'step',
        pkg: 'main',
        step: 'invoke.n',
        target: { name: 'T', address: ADDR },
        call: { func: 'setName', args: [zx] },
        verdict: { status: 'unchecked', detail: 'no derivable getter' },
      },
    ]);
    expect(rows[0]).toMatchObject({ status: 'unchecked', call: { func: 'setName', args: [zx] } });
  });
});

describe('toRows: a value the report form cannot hold', () => {
  const cyclic = () => {
    const c: Record<string, unknown> = {};
    c.self = c;
    return c;
  };
  const DETAIL = 'report form: Maximum call stack size exceeded';

  it('makes an error row of a declared finding whose outcome cannot be walked, the others stand', () => {
    const good = declared('invoke.good', { expected: '7', actual: '7' });
    const alone = toRows([good]);
    const out = toRows([good, declared('invoke.bad', { expected: cyclic(), actual: '1' })]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual(alone[0]);
    expect(out[1]).toEqual({ pkg: 'main', step: 'invoke.bad', kind: 'invoke', status: 'error', order: 1, detail: DETAIL });
    expect(Object.keys(out[1])).toEqual(['pkg', 'step', 'kind', 'status', 'order', 'detail']);
  });

  it('makes an orphan error row of an orphan finding whose outcome cannot be walked', () => {
    const out = toRows([orphan('invoke.bad', { actual: cyclic() }), orphan('invoke.good')]);
    expect(out[0]).toEqual({
      pkg: 'main',
      step: 'invoke.bad',
      kind: 'invoke',
      status: 'orphan',
      order: 0,
      orphan: { effect: 'error', conflicting: false },
      detail: DETAIL,
    });
    expect(out[1].status).toBe('orphan');
    expect(out[1].order).toBe(1);
    expect(out[1].check).toBeDefined();
  });

  it('makes the one (enumeration) error row of an enumeration with a row it cannot convert', () => {
    const rows = [
      { step: 'e.ok', status: 'in-sync' },
      { step: 'e.bad', status: 'drift', check: { rule: 'r', getter: 'g', expected: 1, actual: cyclic() } },
    ];
    const out = toRows([
      declared('invoke.good', { expected: '7', actual: '7' }),
      { of: 'enumeration', pkg: 'main', index: 3, returned: rows },
    ]);
    expect(out.map((r) => r.step)).toEqual(['invoke.good', '(enumeration 3)']);
    expect(out[1]).toEqual({
      pkg: 'main',
      step: '(enumeration 3)',
      kind: 'enumeration',
      status: 'error',
      order: 1,
      detail: DETAIL,
    });
  });
});

describe('toRows: an unresolved verdict', () => {
  it('an unresolved verdict is an unresolved row with its detail', () => {
    const [r] = toRows([
      { of: 'step', pkg: 'p:1@main', step: 'invoke.x', verdict: { status: 'unresolved', detail: 'why' } },
    ]);
    expect(r).toMatchObject({ step: 'invoke.x', kind: 'invoke', status: 'unresolved', detail: 'why' });
  });

  it('unresolved rows leave the exit code alone', () => {
    const rows = toRows([
      { of: 'step', pkg: 'p:1@main', step: 'invoke.x', verdict: { status: 'unresolved', detail: 'why' } },
    ]);
    expect(exitCodeOf(buildReport({ pkg: 'p:1@main', chainId: 1, block: 1n, steps: rows, pending: [] }))).toBe(0);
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
  const report = (steps: StepResult[] = [], pending: PendingChange[] = [], transportFailures = 0): PlanReport =>
    buildReport({ pkg: 'demo:1.0.0', chainId: 31337, block: 123n, steps, pending, transportFailures });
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

  it('is 1 when a read failed on the RPC transport, also with drift or pending changes', () => {
    expect(exitCodeOf(report([step({ status: 'error' })], [], 1))).toBe(1);
    expect(exitCodeOf(report([step({ status: 'drift' })], [{ step: 'deploy.x', change: 'added' }], 3))).toBe(1);
    expect(report([], [], 2).summary).toEqual({ 'rpc:transport-error': 2 });
    expect(report([], [], 0).summary).toEqual({});
  });
  describe('with a Safe section', () => {
    const withSafe = (safe: PlanReport['safe'], steps: StepResult[] = [], pending: PendingChange[] = []): PlanReport =>
      buildReport({ pkg: 'demo:1.0.0', chainId: 31337, block: 123n, steps, pending, safe });

    it('is 0 for a Safe section with batches and nothing wrong', () => {
      expect(exitCodeOf(withSafe(safeReport()))).toBe(0);
    });

    it('Safe errors are 1, even with drift', () => {
      const safe = safeReport({ errors: [{ step: 'invoke.x', detail: 'reverted' }] });
      expect(exitCodeOf(withSafe(safe))).toBe(1);
      expect(exitCodeOf(withSafe(safe, [step({ status: 'drift' })], [{ step: 's', change: 'added' }]))).toBe(1);
    });

    it('a refused signature in a batch is 2', () => {
      const refused = batch({ signatures: [signature(), signature({ accepted: false, error: 'GS026' })] });
      expect(exitCodeOf(withSafe(safeReport({ stages: [refused] })))).toBe(2);
    });

    it('a refused signature in a later batch is 2 too', () => {
      const refused = batch({ signatures: [signature({ accepted: false })] });
      expect(exitCodeOf(withSafe(safeReport({ stages: [batch(), refused] })))).toBe(2);
    });

    it('an unknown signature is 2', () => {
      expect(exitCodeOf(withSafe(safeReport({ unknownSignatures: [signature({ accepted: false })] })))).toBe(2);
    });

    it('fewer signatures than the threshold do not change the code', () => {
      const short = batch({ signatures: [signature(), signature()], confirmations: 1, threshold: 2 });
      expect(exitCodeOf(withSafe(safeReport({ stages: [short] })))).toBe(0);
    });

    it('a transport failure is 1 over a refused signature', () => {
      const refused = batch({ signatures: [signature({ accepted: false })] });
      const r = buildReport({
        pkg: 'p',
        chainId: 1,
        block: 1n,
        steps: [],
        pending: [],
        safe: safeReport({ stages: [refused] }),
        transportFailures: 1,
      });
      expect(exitCodeOf(r)).toBe(1);
    });
  });
});
