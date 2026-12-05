import * as viem from 'viem';
import { ChainArtifacts, ChainBuilderContext } from '@usecannon/builder';
import fixture from './__fixtures__/PlanFixture.json';
import { checkOrphan, findContractsByAddress } from './orphan';
import { toRows } from './rows';
import { fakeReader } from './__fixtures__/reader';
import { HintsModule } from './hints';

const abi = fixture.abi as viem.Abi;
// checksummed: the report carries EIP-55 addresses; its lower-case form differs (…AA vs …aa)
const ADDR = '0x00000000000000000000000000000000000000AA' as viem.Address;
const NESTED = '0x00000000000000000000000000000000000000bb' as viem.Address;
const A = '0x1111111111111111111111111111111111111111' as viem.Address;
const B = '0x2222222222222222222222222222222222222222' as viem.Address;
const HASH1 = `0x${'01'.repeat(32)}` as viem.Hex;
const HASH2 = `0x${'02'.repeat(32)}` as viem.Hex;

const ctx = {
  contracts: { Fixture: { address: ADDR, abi, contractName: 'PlanFixture' } },
  imports: {
    sub: {
      url: '',
      contracts: { Nested: { address: NESTED, abi, contractName: 'PlanFixture' } },
      imports: { deeper: { url: '', contracts: {}, imports: {} } },
    },
  },
} as unknown as ChainBuilderContext;

const enc = (name: string, args: unknown[]) => viem.encodeFunctionData({ abi, functionName: name, args });

const artifactsOf = (txns: Record<string, { hash: string; events?: Record<string, { args: string[] }[]> }>) =>
  ({
    txns: Object.fromEntries(Object.entries(txns).map(([k, v]) => [k, { events: {}, ...v }])),
  } as unknown as ChainArtifacts);

const orphanRows = async (a: Parameters<typeof checkOrphan>[0]) => toRows(await checkOrphan(a));

const base = (over: Partial<Parameters<typeof checkOrphan>[0]>) => ({
  pkg: 'main',
  step: 'invoke.old',
  artifacts: artifactsOf({ old: { hash: HASH1 } }),
  ctx,
  reader: fakeReader({}),
  hints: {} as HintsModule,
  ...over,
});

describe('findContractsByAddress', () => {
  it('finds a top-level contract case-insensitively', () => {
    const f = findContractsByAddress(ctx, ADDR.toLowerCase() as viem.Address);
    expect(f).toEqual([{ name: 'Fixture', abi }]);
  });

  it('descends into nested imports', () => {
    expect(findContractsByAddress(ctx, NESTED)).toEqual([{ name: 'Nested', abi }]);
  });

  it('returns nothing for an unknown address', () => {
    expect(findContractsByAddress(ctx, A)).toEqual([]);
  });

  it('returns every contract at the address: the own ones in order, then those of imports', () => {
    const shared = {
      contracts: { First: { address: A, abi: [] }, Other: { address: B, abi }, Second: { address: A, abi } },
      imports: { sub: { contracts: { Third: { address: A, abi: [] } } } },
    } as unknown as ChainBuilderContext;
    expect(findContractsByAddress(shared, A).map((f) => f.name)).toEqual(['First', 'Second', 'Third']);
  });
});

describe('checkOrphan', () => {
  const delay5 = { [`${ADDR}|getDelay|[]`]: 5n };

  it('decodes an invoke orphan and finds it in sync', async () => {
    const rows = await orphanRows(
      base({ reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: enc('setDelay', [5n]) } }, values: delay5 }) })
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      pkg: 'main',
      step: 'invoke.old',
      kind: 'invoke',
      status: 'orphan',
      order: 0,
      orphan: { effect: 'in-sync', conflicting: false },
      target: { name: 'Fixture', address: ADDR },
      call: { func: 'setDelay', args: ['5'] },
      slot: { address: ADDR, getter: 'getDelay', keys: '[]' },
      check: { rule: 'auto:equal/1', getter: 'getDelay', expected: ['5'], actual: ['5'] },
    });
  });

  it('reports the target and slot address checksummed when the node returns it in lower case', async () => {
    const rows = await orphanRows(
      base({
        reader: fakeReader({
          txns: { [HASH1]: { to: ADDR.toLowerCase() as viem.Address, input: enc('setDelay', [5n]) } },
          values: delay5,
        }),
      })
    );
    expect(rows[0].target).toEqual({ name: 'Fixture', address: '0x00000000000000000000000000000000000000AA' });
    expect(rows[0].slot).toEqual({ address: '0x00000000000000000000000000000000000000AA', getter: 'getDelay', keys: '[]' });
    expect(rows[0].orphan).toEqual({ effect: 'in-sync', conflicting: false });
  });

  it('decodes against the contract at that address whose ABI has the function (a proxy recorded twice)', async () => {
    // a proxy is recorded bare and, through a factory abiOf, again under the ABI of what it routes to
    const fns = (names: string[]) => abi.filter((f) => f.type === 'function' && names.includes(f.name));
    const proxied = {
      contracts: {
        InitialProxy: { address: ADDR, abi: fns(['nominateNewOwner', 'owner']) },
        Proxy: { address: ADDR, abi: fns(['nominateNewOwner', 'owner', 'setDelay', 'getDelay']) },
      },
    } as unknown as ChainBuilderContext;
    const rows = await orphanRows(
      base({
        ctx: proxied,
        reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: enc('setDelay', [5n]) } }, values: delay5 }),
      })
    );
    expect(rows[0]).toMatchObject({
      target: { name: 'Proxy', address: ADDR },
      orphan: { effect: 'in-sync', conflicting: false },
      check: { rule: 'auto:equal/1', getter: 'getDelay', expected: ['5'], actual: ['5'] },
    });
    const none = await orphanRows(
      base({ ctx: proxied, reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: enc('setValue', [5n]) } } }) })
    );
    expect(none[0].detail).toBe(`cannot decode input ${enc('setValue', [5n]).slice(0, 10)} against InitialProxy, Proxy`);
  });

  it('marks an orphan whose value was overwritten as drift', async () => {
    const rows = await orphanRows(
      base({
        reader: fakeReader({
          txns: { [HASH1]: { to: ADDR, input: enc('setDelay', [7n]) } },
          values: delay5,
        }),
      })
    );
    expect(rows[0].orphan).toEqual({ effect: 'drift', conflicting: false });
    expect(rows[0].check?.expected).toEqual(['7']);
    expect(rows[0].check?.actual).toEqual(['5']);
  });

  it('returns one skipped row for a step matched by hints.skip', async () => {
    const rows = await orphanRows(base({ hints: { skip: ['invoke.old'] } }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ step: 'invoke.old', kind: 'invoke', status: 'skipped', order: 0 });
    expect(rows[0].orphan).toBeUndefined();
  });

  it.each(['var.x', 'deploy.y', 'setting.z'])('gives an unchecked orphan row for %s', async (step) => {
    const rows = await orphanRows(base({ step, artifacts: {} as ChainArtifacts }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      step,
      kind: step.split('.')[0],
      status: 'orphan',
      orphan: { effect: 'unchecked', conflicting: false },
    });
  });

  it('does not read the transactions of a non-invoke orphan', async () => {
    const rows = await orphanRows(
      base({
        step: 'deploy.y',
        artifacts: artifactsOf({ y: { hash: HASH1 } }),
        reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: enc('setDelay', [5n]) } }, values: delay5 }),
      })
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].orphan).toEqual({ effect: 'unchecked', conflicting: false });
    expect(rows[0].call).toBeUndefined();
  });

  it('gives one unchecked row for an invoke without transactions', async () => {
    const rows = await orphanRows(base({ artifacts: artifactsOf({}) }));
    expect(rows).toHaveLength(1);
    expect(rows[0].orphan).toEqual({ effect: 'unchecked', conflicting: false });
  });

  it('gives an unchecked row for a transaction without a hash', async () => {
    const rows = await orphanRows(base({ artifacts: artifactsOf({ old: { hash: '' } }) }));
    expect(rows).toHaveLength(1);
    expect(rows[0].orphan).toEqual({ effect: 'unchecked', conflicting: false });
  });

  it('gives one row per transaction', async () => {
    const rows = await orphanRows(
      base({
        artifacts: artifactsOf({ a: { hash: HASH1 }, b: { hash: HASH2 } }),
        reader: fakeReader({
          txns: {
            [HASH1]: { to: ADDR, input: enc('setDelay', [5n]) },
            [HASH2]: { to: ADDR, input: enc('addToAllowlist', [A]) },
          },
          values: { ...delay5, [`${ADDR}|getAllowlist|[]`]: [A] },
        }),
      })
    );
    expect(rows.map((r) => r.call?.func)).toEqual(['setDelay', 'addToAllowlist']);
    expect(rows.map((r) => r.orphan?.effect)).toEqual(['in-sync', 'in-sync']);
  });

  it('turns a failing getTransaction into an error row', async () => {
    const rows = await orphanRows(base({ reader: fakeReader({ txns: {} }) }));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('orphan');
    expect(rows[0].orphan).toEqual({ effect: 'error', conflicting: false });
    expect(rows[0].detail).toContain('transaction not found');
  });

  it('turns a target outside the record into an error row', async () => {
    const rows = await orphanRows(
      base({ reader: fakeReader({ txns: { [HASH1]: { to: A, input: enc('setDelay', [5n]) } } }) })
    );
    expect(rows[0].orphan?.effect).toBe('error');
    expect(rows[0].detail).toContain(A);
  });

  it('names a target outside the record checksummed when the node returns it in lower case', async () => {
    const rows = await orphanRows(
      base({
        reader: fakeReader({
          txns: { [HASH1]: { to: '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed', input: enc('setDelay', [5n]) } },
        }),
      })
    );
    expect(rows[0].orphan).toEqual({ effect: 'error', conflicting: false });
    expect(rows[0].detail).toBe('target 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed is not a contract of this package');
  });

  it('turns undecodable input into an error row', async () => {
    const rows = await orphanRows(base({ reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: '0xdeadbeef' } } }) }));
    expect(rows[0].orphan?.effect).toBe('error');
    expect(rows[0].detail).toContain('0xdeadbeef');
  });

  it('an orphan whose call data cannot be decoded is an error row with its target; the next orphan stands', async () => {
    const selector = viem.toFunctionSelector(
      abi.find((f) => f.type === 'function' && f.name === 'setDelay') as viem.AbiFunction
    );
    const rows = await orphanRows(
      base({
        artifacts: artifactsOf({ first: { hash: HASH1 }, second: { hash: HASH2 } }),
        reader: fakeReader({
          txns: {
            [HASH1]: { to: ADDR, input: `${selector}00` },
            [HASH2]: { to: ADDR, input: enc('setDelay', [5n]) },
          },
          values: delay5,
        }),
      })
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      status: 'orphan',
      orphan: { effect: 'error' },
      target: { name: 'Fixture', address: ADDR },
    });
    expect(rows[0].detail?.startsWith('input: ')).toBe(true);
    expect(rows[0].call).toBeUndefined();
    expect(rows[1]).toMatchObject({
      status: 'orphan',
      orphan: { effect: 'in-sync' },
      call: { func: 'setDelay', args: ['5'] },
    });
  });

  it('gives an unchecked row for a call without a derivable check', async () => {
    const rows = await orphanRows(
      base({
        reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: enc('initializeThing', [`0x${'ab'.repeat(32)}`]) } } }),
      })
    );
    expect(rows[0].orphan).toEqual({ effect: 'unchecked', conflicting: false });
    expect(rows[0].call?.func).toBe('initializeThing');
    expect(rows[0].check).toBeUndefined();
    // the same text a declared step without a getter carries
    expect(rows[0].detail).toBe('no derivable getter');
  });

  it('lets a hint check first and names the rule hint:<name>', async () => {
    const rows = await orphanRows(
      base({
        hints: {
          checks: {
            setDelay: async () => ({ status: 'drift', getter: 'custom', expected: 'x', actual: 'y' }),
          },
        },
        reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: enc('setDelay', [5n]) } }, values: delay5 }),
      })
    );
    expect(rows[0].orphan?.effect).toBe('drift');
    expect(rows[0].check).toEqual({ rule: 'hint:setDelay', getter: 'custom', expected: 'x', actual: 'y' });
  });

  it('falls back to the derived check when the hint returns null', async () => {
    const rows = await orphanRows(
      base({
        hints: { checks: { setDelay: async () => null } },
        reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: enc('setDelay', [5n]) } }, values: delay5 }),
      })
    );
    expect(rows[0].check?.rule).toBe('auto:equal/1');
    expect(rows[0].orphan?.effect).toBe('in-sync');
  });

  it('turns a throwing hint into an error row', async () => {
    const rows = await orphanRows(
      base({
        hints: {
          checks: {
            setDelay: async () => {
              throw new Error('hint blew up');
            },
          },
        },
        reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: enc('setDelay', [5n]) } }, values: delay5 }),
      })
    );
    expect(rows[0].orphan?.effect).toBe('error');
    expect(rows[0].detail).toBe('hint setDelay: hint blew up');
    expect(rows[0].target).toEqual({ name: 'Fixture', address: ADDR });
    expect(rows[0].call?.func).toBe('setDelay');
  });

  it('passes the recorded events of the transaction to the check', async () => {
    // chain holds 5, orphan wrote 7; the recorded event says the contract normalized 7 to 5
    const rows = await orphanRows(
      base({
        artifacts: artifactsOf({ old: { hash: HASH1, events: { Normalized: [{ args: ['5'] }] } } }),
        reader: fakeReader({ txns: { [HASH1]: { to: ADDR, input: enc('setDelay', [7n]) } }, values: delay5 }),
      })
    );
    expect(rows[0].orphan?.effect).toBe('in-sync');
  });
});
