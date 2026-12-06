import {
  batch,
  EOA,
  HASH,
  OTHER_HASH,
  OWNER_A,
  OWNER_B,
  SAFE,
  safeReport,
  signature,
  signerStage,
  TARGET,
  OTHER_TARGET,
} from './__fixtures__/safe-report';
import { buildReport, toJson, toMarkdown } from './report';
import { PendingChange, PlanReport, StepResult } from './types';

const ADDR = '0x00000000000000000000000000000000000000a1' as const;
const ADDR2 = '0x00000000000000000000000000000000000000b2' as const;

function step(over: Partial<StepResult> = {}): StepResult {
  return { pkg: 'demo:1.0.0', step: 'invoke.setup', kind: 'invoke', status: 'in-sync', order: 0, ...over };
}

function report(steps: StepResult[] = [], pending: PendingChange[] = []): PlanReport {
  return buildReport({
    pkg: 'demo:1.0.0',
    chainId: 31337,
    block: 123n,
    steps,
    pending,
    generatedAt: new Date('2026-01-02T03:04:05.000Z'),
  });
}

function driftStep(over: Partial<StepResult> = {}): StepResult {
  return step({
    status: 'drift',
    target: { name: 'Thing', address: ADDR },
    call: { func: 'setValue', args: [7n, 'abc'] },
    check: { rule: 'r', getter: 'value', expected: '7', actual: '8' },
    ...over,
  });
}

function orphan(name: string, conflicting: boolean, over: Partial<StepResult> = {}): StepResult {
  return step({
    step: name,
    status: 'orphan',
    orphan: { effect: 'drift', conflicting },
    ...over,
  });
}

describe('buildReport', () => {
  it('fills the header fields', () => {
    const r = report();
    expect(r.version).toBe(1);
    expect(r.package).toBe('demo:1.0.0');
    expect(r.chainId).toBe(31337);
    expect(r.block).toBe('123');
    expect(r.mode).toBe('record');
    expect(r.generatedAt).toBe('2026-01-02T03:04:05.000Z');
  });

  it('mode is record unless the caller says recordless', () => {
    const base = { pkg: 'demo', chainId: 1, block: 1n, steps: [], pending: [] };
    expect(buildReport(base).mode).toBe('record');
    expect(buildReport({ ...base, mode: 'recordless' }).mode).toBe('recordless');
  });

  it('counts an unresolved row under kind:unresolved', () => {
    expect(report([step({ status: 'unresolved', detail: 'why' })]).summary).toEqual({ 'invoke:unresolved': 1 });
  });

  it('defaults generatedAt to now', () => {
    const before = Date.now();
    const r = buildReport({ pkg: 'demo', chainId: 1, block: 1n, steps: [], pending: [] });
    const at = new Date(r.generatedAt).getTime();
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it('counts kind:status and pending:change, keys sorted', () => {
    const r = report(
      [
        step({ kind: 'invoke', status: 'in-sync' }),
        step({ kind: 'invoke', status: 'in-sync' }),
        step({ kind: 'deploy', status: 'drift' }),
        step({ kind: 'invoke', status: 'error' }),
      ],
      [
        { step: 'a', change: 'removed' },
        { step: 'b', change: 'added' },
        { step: 'c', change: 'added' },
      ]
    );
    expect(r.summary).toEqual({
      'deploy:drift': 1,
      'invoke:error': 1,
      'invoke:in-sync': 2,
      'pending:added': 2,
      'pending:removed': 1,
    });
    expect(Object.keys(r.summary)).toEqual([
      'deploy:drift',
      'invoke:error',
      'invoke:in-sync',
      'pending:added',
      'pending:removed',
    ]);
  });

  it('keeps steps and pending as given', () => {
    const steps = [step({ step: 'x' })];
    const pending: PendingChange[] = [{ step: 'y', change: 'changed' }];
    const r = report(steps, pending);
    expect(r.steps).toEqual(steps);
    expect(r.pending).toEqual(pending);
  });
});

describe('toJson', () => {
  it('serializes bigints, nested too, as decimal strings and carries the version', () => {
    const r = report([
      driftStep({
        call: { func: 'f', args: [[1n, { deep: 2n }]] },
        check: { rule: 'r', getter: 'g', expected: { n: [3n] }, actual: 5n },
      }),
    ]);
    const text = toJson(r);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text).toContain('  "version": 1,');
    const parsed = JSON.parse(text);
    expect(parsed.steps[0].check.actual).toBe('5');
    expect(parsed.steps[0].check.expected).toEqual({ n: ['3'] });
    expect(parsed.steps[0].call.args).toEqual([['1', { deep: '2' }]]);
    expect(parsed.block).toBe('123');
  });
});

describe('toMarkdown', () => {
  it('writes the header, the summary and nothing else for an in-sync report', () => {
    const md = toMarkdown(report([step()]));
    expect(md).toContain('# cannon plan — demo:1.0.0\n');
    expect(md).toContain('chain id 31337, block 123, generated 2026-01-02T03:04:05.000Z');
    expect(md).toContain('## Summary');
    expect(md).toContain('| invoke:in-sync | 1 |');
    expect(md).not.toContain('## Drift');
    expect(md).not.toContain('## Orphans');
    expect(md).not.toContain('## Will change');
    expect(md).not.toContain('## Not checked');
    expect(md.endsWith('|\n')).toBe(true);
  });

  it('puts an unresolved row in its own section after Will change and before Not checked', () => {
    const md = toMarkdown(
      report(
        [
          step({ step: 'invoke.u', status: 'unresolved', detail: 'why' }),
          step({ step: 'invoke.n', status: 'unchecked', detail: 'skipped for a reason' }),
        ],
        [{ step: 'deploy.x', change: 'added' }]
      )
    );
    const at = (h: string) => md.indexOf(h);
    expect(at('## Will change')).toBeGreaterThan(-1);
    expect(at('## Unresolved')).toBeGreaterThan(at('## Will change'));
    expect(at('## Not checked')).toBeGreaterThan(at('## Unresolved'));
    const unresolved = md.slice(at('## Unresolved'), at('## Not checked'));
    expect(unresolved).toContain('invoke.u');
    expect(unresolved).not.toContain('invoke.n');
    expect(md.slice(at('## Not checked'))).not.toContain('invoke.u');
    expect(toMarkdown(report([step()]))).not.toContain('## Unresolved');
  });

  it('a recordless report says under the header that every check reads the fork block; a record report does not', () => {
    const base = { pkg: 'demo:1.0.0', chainId: 31337, block: 123n, steps: [], pending: [] };
    const line = 'No record: the cannonfile was built on a local fork of block 123, every check reads block 123.';
    const md = toMarkdown(buildReport({ ...base, mode: 'recordless' }));
    const lines = md.split('\n');
    expect(lines[2]).toMatch(/^chain id 31337, block 123, generated /);
    expect(lines.slice(3, 7)).toEqual(['', line, '', '## Summary']);
    expect(toMarkdown(buildReport(base))).not.toContain('No record');
  });

  it('says the report is incomplete when reads failed on the RPC transport', () => {
    const md = toMarkdown(
      buildReport({ pkg: 'demo:1.0.0', chainId: 31337, block: 123n, steps: [], pending: [], transportFailures: 3 })
    );
    expect(md).toContain('| rpc:transport-error | 3 |');
    expect(md).toContain('**3 read(s) failed on the RPC transport after retries: the report is incomplete, exit 1.**');
    expect(toMarkdown(report())).not.toContain('RPC transport');
  });

  it('renders a drift row with every column', () => {
    const md = toMarkdown(report([driftStep({ explainedBy: 'other.step', detail: 'slot moved' })]));
    expect(md).toContain('## Drift');
    expect(md).toContain('| package | step | target | call | getter | expected | actual | detail |');
    expect(md).toContain(
      `| demo:1.0.0 | invoke.setup | Thing (${ADDR}) | setValue("7", "abc") | value | "7" | "8" | explained by other.step; slot moved |`
    );
  });

  it('renders a bigint call argument and bigint values as decimal strings', () => {
    const md = toMarkdown(
      report([
        driftStep({
          call: { func: 'f', args: [[1n, { deep: 2n }]] },
          check: { rule: 'r', getter: 'g', expected: { n: [3n] }, actual: 5n },
        }),
      ])
    );
    expect(md).toContain('f(["1",{"deep":"2"}])');
    expect(md).toContain('| {"n":["3"]} | "5" |');
  });

  it('falls back to the slot getter and leaves missing values empty', () => {
    const md = toMarkdown(
      report([
        step({
          status: 'unchecked',
          slot: { address: ADDR, getter: 'owner', keys: '[]' },
        }),
      ])
    );
    expect(md).toContain('| demo:1.0.0 | invoke.setup |  |  | owner |  |  |  |');
  });

  it('prefers the check getter over the slot getter', () => {
    const md = toMarkdown(report([driftStep({ slot: { address: ADDR2, getter: 'slotGetter', keys: '[]' } })]));
    expect(md).toContain('| value |');
    expect(md).not.toContain('slotGetter');
  });

  it('puts conflicting orphans first, keeping input order inside each group', () => {
    const md = toMarkdown(
      report([
        orphan('first-clean', false),
        orphan('first-conflict', true),
        orphan('second-clean', false),
        orphan('second-conflict', true),
      ])
    );
    const order = ['first-conflict', 'second-conflict', 'first-clean', 'second-clean'].map((n) => md.indexOf(`| ${n} |`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(md).toContain('effect: drift, conflicting');
    expect(md).toContain('effect: drift, not conflicting');
  });

  it('keeps input order within the drift section', () => {
    const md = toMarkdown(report([driftStep({ step: 'zz' }), driftStep({ step: 'aa' })]));
    expect(md.indexOf('| zz |')).toBeLessThan(md.indexOf('| aa |'));
  });

  it('lists unchecked, skipped and error under Not checked, and in-sync and superseded nowhere', () => {
    const md = toMarkdown(
      report([
        step({ step: 'row-unchecked', status: 'unchecked' }),
        step({ step: 'row-skipped', status: 'skipped' }),
        step({ step: 'row-error', status: 'error', detail: 'rpc failed' }),
        step({ step: 'row-insync', status: 'in-sync' }),
        step({ step: 'row-superseded', status: 'superseded' }),
      ])
    );
    const notChecked = md.slice(md.indexOf('## Not checked'));
    expect(notChecked).toContain('| row-unchecked |');
    expect(notChecked).toContain('| row-skipped |');
    expect(notChecked).toContain('| row-error |');
    expect(notChecked).toContain('rpc failed');
    expect(md).not.toContain('row-insync');
    expect(md).not.toContain('row-superseded');
    expect(md).toContain('| invoke:superseded | 1 |');
    expect(md).not.toContain('## Drift');
  });

  it('omits Will change without pending entries and shows neither note', () => {
    const md = toMarkdown(report([driftStep()]));
    expect(md).not.toContain('## Will change');
    expect(md).not.toContain('Contract sources are not compiled');
    expect(md).not.toContain('does not undo its effect');
  });

  it('shows the sources note for any pending change and the removal line only for removed', () => {
    const md = toMarkdown(report([], [{ step: 'invoke.x', change: 'may-change' }]));
    expect(md).toContain('## Will change');
    expect(md).toContain('| step | change |');
    expect(md).toContain('| invoke.x | may-change |');
    expect(md).toContain('Contract sources are not compiled: a changed contract source is not shown here.');
    expect(md).not.toContain('Removing a step from the cannonfile does not undo its effect on chain.');
    expect(md).toContain('| pending:may-change | 1 |');
  });

  it('shows the removal line when a step is removed', () => {
    const md = toMarkdown(
      report(
        [],
        [
          { step: 'invoke.x', change: 'added' },
          { step: 'invoke.y', change: 'removed' },
        ]
      )
    );
    expect(md).toContain('| invoke.y | removed |');
    expect(md).toContain('Removing a step from the cannonfile does not undo its effect on chain.');
    expect(md).toContain('Contract sources are not compiled: a changed contract source is not shown here.');
  });

  it('orders the sections Drift, Orphans, Will change, Not checked', () => {
    const md = toMarkdown(
      report([step({ status: 'unchecked' }), orphan('o', true), driftStep()], [{ step: 's', change: 'added' }])
    );
    const at = ['## Summary', '## Drift', '## Orphans', '## Will change', '## Not checked'].map((h) => md.indexOf(h));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('truncates a 500-char value to 200 chars ending with an ellipsis', () => {
    const md = toMarkdown(
      report([driftStep({ check: { rule: 'r', getter: 'g', expected: 'x'.repeat(500), actual: 'y' } })])
    );
    const cellText = md
      .split('\n')
      .find((l) => l.includes('xxx'))!
      .split(' | ')[5];
    expect(cellText.length).toBe(200);
    expect(cellText.endsWith('…')).toBe(true);
    expect(cellText).toBe('"' + 'x'.repeat(198) + '…');
  });

  it('keeps a 200-char cell whole and truncates a 201-char one', () => {
    // compact JSON adds two quote characters
    const at200 = 'x'.repeat(198);
    const at201 = 'x'.repeat(199);
    const mdA = toMarkdown(report([driftStep({ check: { rule: 'r', getter: 'g', expected: at200, actual: 'y' } })]));
    const mdB = toMarkdown(report([driftStep({ check: { rule: 'r', getter: 'g', expected: at201, actual: 'y' } })]));
    expect(mdA).toContain(`| "${at200}" |`);
    expect(mdA).not.toContain('…');
    expect(mdB).not.toContain(`| "${at201}" |`);
    expect(mdB).toContain(`| "${'x'.repeat(198)}… |`);
  });

  it('never splits a surrogate pair at the cut', () => {
    // the 199th code unit, where the cut falls, is the first half of the emoji
    const detail = 'a'.repeat(198) + '\u{1F600}' + 'b'.repeat(10);
    const md = toMarkdown(report([driftStep({ detail })]));
    expect(md).toContain(`| ${'a'.repeat(198)}… |`);
    expect(Buffer.from(md, 'utf8').toString('utf8')).toBe(md);
    // a pair that ends before the cut stays whole
    const whole = 'a'.repeat(197) + '\u{1F600}' + 'b'.repeat(10);
    expect(toMarkdown(report([driftStep({ detail: whole })]))).toContain(`| ${'a'.repeat(197)}\u{1F600}… |`);
  });

  it('truncates before escaping, so escapes may lengthen the cell', () => {
    const md = toMarkdown(
      report([driftStep({ check: { rule: 'r', getter: 'g', expected: '|'.repeat(300), actual: 'y' } })])
    );
    expect(md).toContain('"' + '\\|'.repeat(198) + '… |');
  });

  it('escapes pipes and flattens newlines so a value cannot break the table', () => {
    const md = toMarkdown(
      report([
        driftStep({
          check: { rule: 'r', getter: 'g', expected: 'a|b', actual: 'c' },
          detail: 'line one\nline two\r\nline three',
        }),
      ])
    );
    expect(md).toContain('"a\\|b"');
    expect(md).toContain('line one line two line three');
    const driftRow = md.split('\n').find((l) => l.includes('line one'))!;
    // 8 columns -> 9 unescaped pipes
    expect(driftRow.replace(/\\\|/g, '').split('|').length - 1).toBe(9);
  });

  it('escapes a pipe in a pending step name', () => {
    const md = toMarkdown(report([], [{ step: 'a|b', change: 'added' }]));
    expect(md).toContain('| a\\|b | added |');
  });
});

describe('the Safe section', () => {
  const withSafe = (safe: PlanReport['safe']): PlanReport =>
    buildReport({
      pkg: 'demo:1.0.0',
      chainId: 31337,
      block: 123n,
      steps: [],
      pending: [],
      safe,
      generatedAt: new Date('2026-01-02T03:04:05.000Z'),
    });

  it('a report without Safe has no safe key and no Safe section', () => {
    const r = report([driftStep()], [{ step: 'invoke.x', change: 'added' }]);
    expect('safe' in r).toBe(false);
    expect(Object.keys(r)).toEqual([
      'version',
      'package',
      'chainId',
      'block',
      'mode',
      'generatedAt',
      'summary',
      'steps',
      'pending',
    ]);
    expect(Object.keys(JSON.parse(toJson(r)))).not.toContain('safe');
    expect(toMarkdown(r)).not.toContain('## Safe');
    expect(Object.keys(r.summary).filter((k) => k.startsWith('safe:'))).toEqual([]);
  });

  it('toJson carries the safe section as it is', () => {
    const safe = safeReport({ stages: [batch(), signerStage()] });
    expect(JSON.parse(toJson(withSafe(safe))).safe).toEqual(safe);
  });

  it('the Safe section lists errors first, then each stage', () => {
    const safe = safeReport({
      errors: [{ step: 'invoke.broken', detail: 'the first error text' }],
      stages: [
        batch({
          approvedOnChain: [OWNER_A, OWNER_B],
          calls: [
            ...batch().calls,
            { step: 'invoke.setLimit', to: OTHER_TARGET, value: '0', data: '0x01', func: 'setLimit', args: ['7', '5'] },
          ],
        }),
        signerStage(),
      ],
      unknownSignatures: [signature({ safeTxHash: OTHER_HASH, signer: OWNER_B, accepted: false, error: 'under no batch' })],
    });
    const md = toMarkdown(withSafe(safe));
    const at = (needle: string) => {
      const i = md.indexOf(needle);
      expect(i).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(md).toContain('## Safe');
    expect(at('the first error text')).toBeLessThan(at('### Stage 1'));
    expect(at('invoke.broken: the first error text')).toBeGreaterThan(at('## Safe'));
    // the header of the Safe
    expect(md).toContain(`### Safe ${SAFE}`);
    expect(md).toContain('- version: 1.4.1');
    expect(md).toContain('- threshold: 2 of 3 owners');
    expect(md).toContain(`- owners: ${OWNER_A}, ${OWNER_B}, ${EOA}`);
    expect(md).toContain('- nonce: 7');
    expect(md).toContain('- MultiSendCallOnly: not needed');
    // the batch
    expect(md).toContain(`### Stage 1: batch of Safe ${SAFE}, nonce 7`);
    expect(md).toContain(`| invoke.setValue | fixture (${TARGET}) | setValue("42") | 5 |`);
    expect(md).toContain(`| invoke.setLimit | ${OTHER_TARGET} | setLimit("7", "5") | 0 |`);
    expect(md).toContain(`- domain hash: 0x${'aa'.repeat(32)}`);
    expect(md).toContain(`- message hash: 0x${'bb'.repeat(32)}`);
    expect(md).toContain(`- safeTxHash: ${HASH}`);
    expect(md).toContain(`\n${batch().propose}\n`);
    expect(md).toContain('`cast safe simulate`');
    expect(md).toContain('| signer | kind | owner | accepted | error |');
    expect(md).toContain(`| ${OWNER_B} | ecdsa | yes | yes |  |`);
    expect(md).toContain(`Approved on chain: ${OWNER_A}, ${OWNER_B}`);
    expect(md).toContain('Signatures: 2 of 2');
    // the signer stage
    expect(at('### Stage 1')).toBeLessThan(at('### Stage 2'));
    expect(md).toContain(`### Stage 2: transactions of ${EOA} (not a Safe)`);
    expect(md).toContain(`| invoke.fromEoa | ${TARGET} | 0xcafe | 0 |`);
    // unknown signatures last
    expect(md).toContain('### Signatures under hashes no batch has');
    expect(md).toContain('| safeTxHash | signer | kind | owner | accepted | error |');
    expect(md).toContain(`| ${OTHER_HASH} | ${OWNER_B} | ecdsa | yes | no | under no batch |`);
    expect(at('### Stage 2')).toBeLessThan(at('### Signatures under hashes no batch has'));
  });

  it('a batch of a Safe that needs MultiSend names it; a refused signature shows its reason', () => {
    const multi = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';
    const safe = safeReport({
      safes: [{ ...safeReport().safes[0], multiSend: multi }],
      stages: [batch({ signatures: [signature({ accepted: false, owner: false, error: 'GS026' })], confirmations: 0 })],
    });
    const md = toMarkdown(withSafe(safe));
    expect(md).toContain(`- MultiSendCallOnly: ${multi}`);
    expect(md).toContain(`| ${OWNER_A} | ecdsa | no | no | GS026 |`);
    expect(md).toContain('Signatures: 0 of 2');
    expect(md).not.toContain('Approved on chain');
    expect(md).not.toContain('### Signatures under hashes no batch has');
    expect(md).not.toContain('The Safe section is incomplete');
  });

  it('a MultiSend that could not be resolved is not called "not needed"', () => {
    const safe = safeReport({
      safes: [{ ...safeReport().safes[0], multiSend: null, multiSendUnresolved: true }],
      stages: [],
      errors: [{ step: 'invoke.setLimit', detail: 'no MultiSendCallOnly code at 0xdead' }],
    });
    const md = toMarkdown(withSafe(safe));
    expect(md).toContain('- MultiSendCallOnly: not resolved, see the errors above');
    expect(md).not.toContain('not needed');
    expect(md).toContain('invoke.setLimit: no MultiSendCallOnly code at 0xdead');
  });

  it('a batch without signatures has no signature table; an undecoded call shows its data', () => {
    const safe = safeReport({
      stages: [
        batch({
          signatures: [],
          confirmations: 0,
          calls: [{ step: 'invoke.raw', to: null, value: '0', data: '0x6080' }],
        }),
      ],
    });
    const md = toMarkdown(withSafe(safe));
    expect(md).not.toContain('| signer | kind |');
    expect(md).toContain('| invoke.raw | (creation) | 0x6080 | 0 |');
    expect(md).toContain('Signatures: 0 of 2');
  });

  it('an error line with a newline stays one line; an error without a step has no prefix', () => {
    const md = toMarkdown(withSafe(safeReport({ stages: [], errors: [{ detail: 'line one\nline two' }] })));
    expect(md).toContain('- line one line two');
    expect(md).toContain('exit 1');
  });

  it('the Safe section comes after Will change and before Not checked', () => {
    const r = buildReport({
      pkg: 'p',
      chainId: 1,
      block: 1n,
      steps: [step({ status: 'unchecked' })],
      pending: [{ step: 's', change: 'added' }],
      safe: safeReport(),
    });
    const md = toMarkdown(r);
    const at = ['## Will change', '## Safe', '## Not checked'].map((h) => md.indexOf(h));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('summary counts Safe batches, errors and bad signatures', () => {
    const safe = safeReport({
      errors: [{ detail: 'a' }, { detail: 'b' }],
      stages: [
        batch({ signatures: [signature({ accepted: false }), signature({ accepted: false }), signature()] }),
        signerStage(),
        batch({ signatures: [signature({ accepted: false })] }),
      ],
      unknownSignatures: [signature({ safeTxHash: OTHER_HASH, accepted: false })],
    });
    expect(withSafe(safe).summary).toEqual({
      'safe:batch': 2,
      'safe:error': 2,
      'safe:refused-signature': 3,
      'safe:unknown-signature': 1,
    });
    const md = toMarkdown(withSafe(safe));
    expect(md).toContain('| safe:batch | 2 |');
    expect(md).toContain('| safe:refused-signature | 3 |');
  });

  it('summary leaves out a Safe count that is 0', () => {
    expect(withSafe(safeReport({ stages: [signerStage()] })).summary).toEqual({});
    expect(withSafe(safeReport()).summary).toEqual({ 'safe:batch': 1 });
  });
});
