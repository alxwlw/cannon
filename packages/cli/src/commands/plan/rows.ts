import * as viem from 'viem';
import { CodeComparison } from './bytecode';
import { shortError } from './error';
import { kindOf } from './kind';
import { bigintReplacer, canonicalValue, sameValue } from './value';
import { CheckOutcome, PlanReport, Slot, StepResult } from './types';

/** What a producer found out about one step, orphan or package; `toRows` turns it into a report row. */
export type Verdict =
  | { status: 'skipped' }
  | { status: 'unchecked'; detail?: string }
  | { status: 'error'; detail: string }
  | { status: 'unresolved'; detail: string }
  | { status: 'checked'; rule: string; outcome: CheckOutcome }
  | { status: 'code'; comparison: CodeComparison; expected: number | null; actual: number | null };

/** What the row shows of the call a step made; `toRows` puts addresses and values in report form. */
export interface Subject {
  target?: { name: string; address: string };
  call?: { func: string; args: readonly unknown[] };
}

export type OrphanVerdict = Exclude<Verdict, { status: 'code' | 'unresolved' }>;

export type Finding =
  | ({ of: 'step'; pkg: string; step: string; verdict: Verdict } & Subject)
  | ({ of: 'orphan'; pkg: string; step: string; verdict: OrphanVerdict } & Subject)
  | { of: 'package'; pkg: string; verdict: { status: 'unchecked' | 'error'; detail: string } }
  | { of: 'enumeration'; pkg: string; index: number; returned: unknown }
  | { of: 'enumeration'; pkg: string; index: number; threw: unknown };

type Check = NonNullable<StepResult['check']>;

/** What a hints enumeration returns per row; `toRows` checks the shape and sets kind, order and the report form. */
export interface EnumerationRow {
  pkg?: string;
  step: string;
  status: 'in-sync' | 'drift' | 'unchecked' | 'error';
  target?: { name: string; address: string };
  call?: { func: string; args: unknown[] };
  check?: { rule: string; getter: string; expected: unknown; actual: unknown };
  slot?: Slot;
  detail?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';

/** The first reason a value an enumeration returned is not a report row, or null. A falsy optional field is absent. */
function rowProblem(row: unknown): string | null {
  if (!isObject(row)) return 'not an object';
  if (!isString(row.step)) return 'step must be a string';
  if (!['in-sync', 'drift', 'unchecked', 'error'].includes(row.status as string)) {
    return 'status must be in-sync, drift, unchecked or error';
  }
  if (row.pkg && !isString(row.pkg)) return 'pkg must be a string';
  const { target, call, check, slot } = row;
  if (target && !(isObject(target) && isString(target.name) && isString(target.address))) {
    return 'target must have string name and address';
  }
  if (call && !(isObject(call) && isString(call.func) && Array.isArray(call.args))) {
    return 'call must have a string func and an args array';
  }
  if (check && !(isObject(check) && isString(check.rule) && isString(check.getter))) {
    return 'check must have string rule and getter';
  }
  if (slot && !(isObject(slot) && isString(slot.address) && isString(slot.getter) && isString(slot.keys))) {
    return 'slot must have string address, getter and keys';
  }
  if (row.detail && !isString(row.detail)) return 'detail must be a string';
  return null;
}

/** A checked enumeration row in report form; keys outside the row form are dropped. */
function enumerationRow(r: EnumerationRow, pkg: string, order: number): StepResult {
  const sub = subjectFields({ target: r.target || undefined, call: r.call || undefined });
  // `shaped` is a guard of the row form: the literal below is already in order, nothing relies on it
  return shaped({
    pkg: r.pkg || pkg,
    step: r.step,
    kind: 'enumeration',
    status: r.status,
    order,
    ...sub,
    ...(r.check
      ? {
          check: {
            rule: r.check.rule,
            getter: r.check.getter,
            expected: canonicalValue(r.check.expected),
            actual: canonicalValue(r.check.actual),
          },
        }
      : {}),
    ...(r.slot ? { slot: { address: addressOf(r.slot.address), getter: r.slot.getter, keys: r.slot.keys } } : {}),
    ...(r.detail ? { detail: r.detail } : {}),
  });
}

const addressOf = (a: string) => canonicalValue(a) as viem.Address;

function subjectFields(s: Subject): Pick<StepResult, 'target' | 'call'> {
  return {
    ...(s.target ? { target: { name: s.target.name, address: addressOf(s.target.address) } } : {}),
    ...(s.call ? { call: { func: s.call.func, args: canonicalValue([...s.call.args]) as unknown[] } } : {}),
  };
}

/** The `check`, `slot` and `detail` fields of a checked verdict. */
function checkedFields(v: Extract<Verdict, { status: 'checked' }>): Pick<StepResult, 'check' | 'slot' | 'detail'> {
  const { outcome } = v;
  return {
    check: {
      rule: v.rule,
      getter: outcome.getter,
      expected: canonicalValue(outcome.expected),
      actual: canonicalValue(outcome.actual),
    },
    ...(outcome.slot ? { slot: { ...outcome.slot, address: addressOf(outcome.slot.address) } } : {}),
    ...(outcome.detail ? { detail: outcome.detail } : {}),
  };
}

/** The status and the verdict's own fields of a step row (everything but pkg, step, kind, order and the subject). */
function stepFields(v: Verdict): Pick<StepResult, 'status' | 'check' | 'slot' | 'detail'> {
  switch (v.status) {
    case 'skipped':
      return { status: 'skipped' };
    case 'unchecked':
      return { status: 'unchecked', ...(v.detail ? { detail: v.detail } : {}) };
    case 'error':
      return { status: 'error', detail: v.detail };
    case 'unresolved':
      return { status: 'unresolved', detail: v.detail };
    case 'checked':
      return { status: v.outcome.status, ...checkedFields(v) };
    case 'code':
      return {
        status: v.comparison.status,
        check: { rule: 'code', getter: 'getCode', expected: v.expected, actual: v.actual },
        ...(v.comparison.detail ? { detail: v.comparison.detail } : {}),
      };
  }
}

/** Every key of a report row, in the order of `StepResult`. */
const ROW_KEYS = [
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
] as const satisfies readonly (keyof StepResult)[];

// a field added to `StepResult` and missing from `ROW_KEYS` would be dropped from every row: this fails `tsc`
const everyKeyListed: [Exclude<keyof StepResult, (typeof ROW_KEYS)[number]>] extends [never] ? true : never = true;
void everyKeyListed;

/** Puts the keys of a row in the order of `StepResult`, without the ones that are `undefined`. */
function shaped(r: Record<string, unknown>): StepResult {
  return Object.fromEntries(ROW_KEYS.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])) as unknown as StepResult;
}

type Role = 'declared' | 'orphan' | 'other';
interface Entry {
  row: StepResult;
  role: Role;
}

const NOT_ROWS = 'an enumeration must return an array of rows';

/** The row of a finding that cannot be put in report form (a value the conversion cannot walk): an `error` row. */
function entriesOf(f: Finding, at: number): Entry[] {
  try {
    return convert(f, at);
  } catch (e) {
    const row = (r: Omit<StepResult, 'order'>): StepResult => shaped({ ...r, order: at });
    const detail = `report form: ${shortError(e)}`;
    switch (f.of) {
      case 'step':
        return [{ row: row({ pkg: f.pkg, step: f.step, kind: kindOf(f.step), status: 'error', detail }), role: 'other' }];
      case 'orphan':
        return [
          {
            row: row({
              pkg: f.pkg,
              step: f.step,
              kind: kindOf(f.step),
              status: 'orphan',
              orphan: { effect: 'error', conflicting: false },
              detail,
            }),
            role: 'other',
          },
        ];
      case 'enumeration':
        return [
          {
            row: row({ pkg: f.pkg, step: `(enumeration ${f.index})`, kind: 'enumeration', status: 'error', detail }),
            role: 'other',
          },
        ];
      case 'package':
        throw e;
    }
  }
}

function convert(f: Finding, at: number): Entry[] {
  const row = (r: Omit<StepResult, 'order'>): StepResult => shaped({ ...r, order: at });
  switch (f.of) {
    case 'step': {
      const fields = stepFields(f.verdict);
      const r = row({ pkg: f.pkg, step: f.step, kind: kindOf(f.step), ...subjectFields(f), ...fields });
      return [{ row: r, role: 'declared' }];
    }
    case 'orphan': {
      const v = f.verdict;
      const base = { pkg: f.pkg, step: f.step, kind: kindOf(f.step) };
      if (v.status === 'skipped') return [{ row: row({ ...base, status: 'skipped' }), role: 'other' }];
      const fields = stepFields(v);
      const effect = v.status === 'checked' ? v.outcome.status : v.status;
      const r = row({
        ...base,
        ...subjectFields(f),
        ...fields,
        status: 'orphan',
        orphan: { effect: effect as 'in-sync' | 'drift' | 'unchecked' | 'error', conflicting: false },
      });
      return [{ row: r, role: 'orphan' }];
    }
    case 'package':
      return [
        {
          row: row({ pkg: f.pkg, step: '(package)', kind: 'package', status: f.verdict.status, detail: f.verdict.detail }),
          role: 'other',
        },
      ];
    case 'enumeration': {
      const failed = (detail: string): Entry[] => [
        {
          row: row({ pkg: f.pkg, step: `(enumeration ${f.index})`, kind: 'enumeration', status: 'error', detail }),
          role: 'other',
        },
      ];
      if ('threw' in f) return failed(shortError(f.threw));
      const { returned } = f;
      if (!Array.isArray(returned)) return failed(NOT_ROWS);
      for (let j = 0; j < returned.length; j++) {
        const problem = rowProblem(returned[j]);
        if (problem) return failed(`row ${j} is not a report row: ${problem}`);
      }
      return returned.map((r, i) => ({ row: enumerationRow(r as EnumerationRow, f.pkg, at + i), role: 'other' as Role }));
    }
  }
}

const slotKey = (s: Slot) => `${s.address.toLowerCase()}|${s.getter}|${s.keys}`;
const isContainsFamily = (r: StepResult) => r.check?.rule === 'auto:contains' || r.check?.rule === 'auto:notContains';
/** Rows overwrite each other by slot; in a list slot only the same member is the same write. */
const writeKey = (r: StepResult) =>
  isContainsFamily(r)
    ? `list|${slotKey(r.slot as Slot)}|${JSON.stringify(r.check?.expected, bigintReplacer)}`
    : `value|${slotKey(r.slot as Slot)}`;

const memberText = (m: unknown) => (typeof m === 'string' ? m : JSON.stringify(m, bigintReplacer));

/** Links the rows of declared steps and orphans; `out` is changed in place, the enumeration rows come after it. */
function link(out: StepResult[], declared: StepResult[], orphans: StepResult[]): void {
  const conflict = (o: StepResult) => {
    if (o.orphan) o.orphan.conflicting = true;
  };

  // 1. several steps write one slot: the last by order judges
  const last = new Map<string, number>();
  for (const r of declared) last.set(writeKey(r), Math.max(last.get(writeKey(r)) ?? -Infinity, r.order));
  for (const r of declared) {
    if (r.status === 'drift' && r.order < (last.get(writeKey(r)) as number)) r.status = 'superseded';
  }

  // 2. an orphan whose own check finds its value live on the slot
  for (const d of declared) {
    if (d.status !== 'drift' || !d.check) continue;
    const o = orphans.find((x) => x.orphan?.effect === 'in-sync' && writeKey(x) === writeKey(d));
    if (o) {
      d.explainedBy = o.step;
      conflict(o);
    }
  }

  // 3. members of an on-chain list that no step declared
  const groups = new Map<string, StepResult[]>();
  for (const r of declared) {
    if (r.check?.rule !== 'auto:contains') continue;
    const k = slotKey(r.slot as Slot);
    groups.set(k, [...(groups.get(k) || []), r]);
  }
  let next = out.length;
  for (const rows of groups.values()) {
    const first = rows[0];
    const members = rows.map((r) => (r.check as Check).expected);
    const chain = Array.isArray(first.check?.actual) ? (first.check?.actual as unknown[]) : [];
    const extras = chain.filter((m) => !members.some((d) => sameValue(d, m)));
    const row: StepResult = {
      pkg: first.pkg,
      step: '(enumeration)',
      kind: 'enumeration',
      status: extras.length ? 'drift' : 'in-sync',
      order: next++,
      ...(first.target ? { target: first.target } : {}),
      slot: first.slot,
      check: { rule: 'enum:contains', getter: (first.check as Check).getter, expected: members, actual: chain },
    };
    if (extras.length) {
      row.detail = `undeclared member(s): ${extras.map(memberText).join(', ')}`;
      const explainers = orphans.filter(
        (o) =>
          o.check?.rule === 'auto:contains' &&
          slotKey(o.slot as Slot) === slotKey(first.slot as Slot) &&
          extras.some((x) => sameValue(x, o.check?.expected))
      );
      if (explainers.length) {
        row.explainedBy = [...new Set(explainers.map((o) => o.step))].join(', ');
        explainers.forEach(conflict);
      }
    }
    out.push(row);
  }
}

/** Pure. One row per finding (an enumeration: one per returned row), linked. Never mutates its input. */
export function toRows(findings: readonly Finding[]): StepResult[] {
  const entries: Entry[] = [];
  for (const f of findings) entries.push(...entriesOf(f, entries.length));
  const out = entries.map((e) => e.row);
  const declared = entries.filter((e) => e.role === 'declared' && e.row.slot).map((e) => e.row);
  // only an invoke can change live state: var, setting, deploy, contract and router orphans never conflict
  const orphans = entries
    .filter((e) => e.role === 'orphan' && e.row.kind === 'invoke' && e.row.slot && e.row.check)
    .map((e) => e.row);
  link(out, declared, orphans);
  // linking added keys to some rows: every row the module made is put back in the order of `StepResult`
  return out.map((r, i) =>
    i < entries.length && entries[i].role === 'other' ? r : shaped(r as unknown as Record<string, unknown>)
  );
}

export function exitCodeOf(report: PlanReport): 0 | 1 | 2 {
  if ((report.summary['rpc:transport-error'] ?? 0) > 0) return 1;
  if ((report.safe?.errors.length ?? 0) > 0) return 1;
  const drift = report.steps.some((s) => s.status === 'drift' || s.orphan?.conflicting === true);
  const pending = report.pending.some((p) => p.change === 'added' || p.change === 'changed' || p.change === 'removed');
  // fewer signatures than the threshold change nothing: a signature that is bad, or under a hash no batch has, does
  const badSignature = (report.safe?.stages ?? []).some((s) => s.kind === 'batch' && s.signatures.some((x) => !x.accepted));
  const unknown = (report.safe?.unknownSignatures.length ?? 0) > 0;
  return drift || pending || badSignature || unknown ? 2 : 0;
}
