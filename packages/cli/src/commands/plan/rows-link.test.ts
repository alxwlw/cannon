import * as viem from 'viem';
import { declared, eq, member, orphan, slotOf, ADDR, NESTED, A, B, MEMBER, upperOf } from './__fixtures__/findings';
import { callKey, fakeReader } from './__fixtures__/reader';
import { buildReport } from './report';
import { Finding, exitCodeOf, toRows } from './rows';
import { checkSetter } from './setter';
import { StepResult } from './types';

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
  it('explains a declared drift by an orphan whose own check finds the value live', () => {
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
      status: 'drift',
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

  it('explains a declared nominateNewOwner(A) by an orphan nominateNewOwner(B) while B owns the contract', async () => {
    const abi = viem.parseAbi([
      'function nominateNewOwner(address n)',
      'function owner() view returns (address)',
      'function nominatedOwner() view returns (address)',
    ]);
    const reader = fakeReader({
      values: {
        [callKey(ADDR, 'owner', [])]: B,
        [callKey(ADDR, 'nominatedOwner', [])]: viem.zeroAddress,
      },
    });
    const target = { name: 'T', address: ADDR, abi };
    const seams = { reader, hints: {} };
    const d = await checkSetter(
      { step: 'invoke.nominate', target, call: { func: 'nominateNewOwner', args: [A] }, events: {} },
      seams
    );
    const o = await checkSetter(
      {
        step: 'invoke.old',
        target,
        call: { data: viem.encodeFunctionData({ abi, functionName: 'nominateNewOwner', args: [B] }) },
        events: {},
      },
      seams
    );
    const rows = toRows([
      { of: 'step', pkg: 'main', step: 'invoke.nominate', ...d },
      { of: 'orphan', pkg: 'main', step: 'invoke.old', ...o },
    ]);
    expect(rows[0].status).toBe('drift');
    expect(rows[0].explainedBy).toBe('invoke.old');
    expect(rows[1].orphan).toEqual({ effect: 'in-sync', conflicting: true });
    const report = buildReport({ pkg: 'main', chainId: 1, block: 1n, steps: rows, pending: [] });
    expect(exitCodeOf(report)).toBe(2);
  });

  it('explains a drift by an orphan whose value the recorded event confirmed', () => {
    const o = orphan('invoke.old', {
      status: 'in-sync',
      slot: slotOf('getDelay'),
      rule: 'auto:equal/1',
      getter: 'getDelay',
      expected: ['4'],
      actual: ['5'],
      detail: 'normalized by contract (matches recorded event)',
    });
    const out = toRows([eq('invoke.setDelay', '0', '5'), o]);
    expect(out[0].explainedBy).toBe('invoke.old');
    expect(out[1].orphan).toEqual({ effect: 'in-sync', conflicting: true });
  });

  it('explains nothing by an orphan whose own check is not in-sync, whatever it wrote', () => {
    const o = orphan('invoke.old', {
      status: 'drift',
      slot: slotOf('getDelay'),
      rule: 'auto:equal/1',
      getter: 'getDelay',
      expected: ['5'],
      actual: ['7'],
    });
    const out = toRows([eq('invoke.setDelay', '0', '5'), o]);
    expect(out[0].explainedBy).toBeUndefined();
    expect(out[1].orphan?.conflicting).toBe(false);
  });

  it('in a list slot explains only by the same member: an add of X explains a removal of X, an add of Y nothing', () => {
    const removal = toRows([
      member('invoke.removeX', 'auto:notContains', A, [A]),
      orphan('invoke.old', {
        status: 'in-sync',
        slot: slotOf('getAllowlist'),
        rule: 'auto:contains',
        getter: 'getAllowlist',
        expected: A,
        actual: [A],
      }),
    ]);
    expect(removal[0].status).toBe('drift');
    expect(removal[0].explainedBy).toBe('invoke.old');
    expect(removal[1].orphan).toEqual({ effect: 'in-sync', conflicting: true });

    const other = toRows([
      member('invoke.addX', 'auto:contains', A, [B]),
      orphan('invoke.old', {
        status: 'in-sync',
        slot: slotOf('getAllowlist'),
        rule: 'auto:contains',
        getter: 'getAllowlist',
        expected: B,
        actual: [B],
      }),
    ]);
    expect(other[0].status).toBe('drift');
    expect(other[0].explainedBy).toBeUndefined();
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
