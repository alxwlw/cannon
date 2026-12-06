import _ from 'lodash';
import * as viem from 'viem';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { ChainArtifacts, DeploymentInfo, RawChainDefinition } from '@usecannon/builder';
import { loadAnchors, resolveSynthesis } from './unresolved';

const CHAIN_ID = 13370;

const A1 = viem.getAddress('0x00000000000000000000000000000000000000a1');
const A2 = viem.getAddress('0x00000000000000000000000000000000000000a2');
const A3 = viem.getAddress('0x00000000000000000000000000000000000000a3');
const ANCHOR = viem.getAddress('0x00000000000000000000000000000000000000b1');
const ANCHOR2 = viem.getAddress('0x00000000000000000000000000000000000000b2');
const ANCHOR3 = viem.getAddress('0x00000000000000000000000000000000000000b3');
// the example address of EIP-55: its checksum mixes cases
const MIXED = viem.getAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed');
// one letter of it in the other case: still mixed case, the checksum is wrong
const BAD_CHECKSUM = MIXED.replace(/[a-f]/, (c) => c.toUpperCase());

const contracts = (o: Record<string, viem.Address>) =>
  ({ contracts: _.mapValues(o, (address) => ({ address })) } as unknown as ChainArtifacts);

const recordOf = (def: RawChainDefinition, state: Record<string, unknown>): DeploymentInfo =>
  ({
    generator: 'cannon plan-unresolved',
    timestamp: 0,
    def,
    state: _.mapValues(state, (artifacts, k) => ({ artifacts, hash: `hash-${k}`, version: 1 })),
    meta: {},
    options: {},
    miscUrl: '',
  } as unknown as DeploymentInfo);

const run = (record: DeploymentInfo, failed: Record<string, string> = {}, anchors = {}) =>
  resolveSynthesis(record, new Map(Object.entries(failed)), anchors, CHAIN_ID);

describe('loadAnchors', () => {
  let dir: string;
  const write = async (content: string) => {
    const file = path.join(dir, 'anchors.json');
    await fs.writeFile(file, content);
    return file;
  };
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anchors-'));
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('gives no anchors without a file', async () => {
    expect(await loadAnchors()).toEqual({});
  });

  it('gives the addresses checksummed', async () => {
    const file = await write(
      JSON.stringify({
        'contracts.Plain': ANCHOR.toLowerCase(),
        'imports.sub.imports.deep.contracts.C': ANCHOR2,
        // all upper case carries no checksum, as all lower case
        'contracts.Upper': `0x${MIXED.slice(2).toUpperCase()}`,
      })
    );
    expect(await loadAnchors(file)).toEqual({
      'contracts.Plain': ANCHOR,
      'imports.sub.imports.deep.contracts.C': ANCHOR2,
      'contracts.Upper': MIXED,
    });
  });

  it.each([
    ['not an object', '[1]', 'not a JSON object'],
    ['a key that is no path', JSON.stringify({ 'contract.X': ANCHOR }), 'contract.X: not a contracts'],
    ['a key without a name', JSON.stringify({ 'contracts.': ANCHOR }), 'contracts.: not a contracts'],
    ['a value that is no address', JSON.stringify({ 'contracts.X': '0x12' }), 'contracts.X: not an address'],
    [
      'a mixed-case value with a wrong checksum',
      JSON.stringify({ 'contracts.X': BAD_CHECKSUM }),
      'contracts.X: mixed-case address with a wrong EIP-55 checksum',
    ],
  ])('refuses %s, naming the key', async (_n, content, text) => {
    const file = await write(content);
    await expect(loadAnchors(file)).rejects.toThrow(`anchors ${file}: ${text}`);
  });
});

describe('resolveSynthesis', () => {
  it('a step that did not run on the fork is unresolved with its error', async () => {
    const def: RawChainDefinition = {
      name: 'plan-unresolved',
      version: '1.0.0',
      invoke: { a: { target: ['X'], func: 'f' }, b: { target: ['X'], func: 'g', depends: ['invoke.a'] } },
    };
    const r = await run(recordOf(def, { 'invoke.b': {} }), { 'invoke.a': 'boom' });
    expect(r.verdicts.get('invoke.a')).toEqual({ status: 'unresolved', detail: 'did not run on the fork: boom' });
    expect(r.verdicts.get('invoke.b')).toEqual({
      status: 'unresolved',
      detail: 'depends on invoke.a: did not run on the fork: boom',
    });
  });

  const plainDef: RawChainDefinition = {
    name: 'plan-unresolved',
    version: '1.0.0',
    deploy: { c2: { artifact: 'C2', create2: true }, plain: { artifact: 'Plain' } },
    invoke: { usePlain: { target: ['plain'], func: 'f', depends: ['deploy.plain'] } },
  };
  const plainState = () => ({
    'deploy.c2': contracts({ c2: A1 }),
    'deploy.plain': contracts({ plain: A2 }),
    'invoke.usePlain': {},
  });

  it('a step in failed that sits downstream of an unresolved step reads depends on', async () => {
    const def: RawChainDefinition = {
      name: 'plan-unresolved',
      version: '1.0.0',
      invoke: { a: { target: ['X'], func: 'f' }, b: { target: ['X'], func: 'g', depends: ['invoke.a'] } },
    };
    const r = await run(recordOf(def, {}), {
      'invoke.a': 'boom',
      'invoke.b': 'dependency operation not completed: invoke.a',
    });
    expect(r.verdicts.get('invoke.b')).toEqual({
      status: 'unresolved',
      detail: 'depends on invoke.a: did not run on the fork: boom',
    });
  });

  describe('a router', () => {
    const def: RawChainDefinition = {
      name: 'plan-unresolved',
      version: '1.0.0',
      router: { Rt: { contracts: [] } },
      invoke: { useRt: { target: ['Rt'], func: 'f', depends: ['router.Rt'] } },
    } as unknown as RawChainDefinition;
    const state = () => ({ 'router.Rt': contracts({ Rt: A1 }), 'invoke.useRt': {} });

    it('without CREATE2 and without an anchor is unresolved, its dependent inherits it', async () => {
      const r = await run(recordOf(def, state()));
      expect(r.verdicts.get('router.Rt')).toEqual({
        status: 'unresolved',
        detail: 'not CREATE2 and no anchor for contracts.Rt',
      });
      expect(r.verdicts.get('invoke.useRt')).toEqual({
        status: 'unresolved',
        detail: 'depends on router.Rt: not CREATE2 and no anchor for contracts.Rt',
      });
    });

    it('with an anchor takes it and has no verdict', async () => {
      const r = await run(recordOf(def, state()), {}, { 'contracts.Rt': ANCHOR });
      expect(r.verdicts.size).toBe(0);
      expect(r.record.state['router.Rt'].artifacts.contracts!.Rt.address).toBe(ANCHOR);
    });
  });

  it('a CREATE2 deploy is resolved', async () => {
    const r = await run(recordOf(plainDef, plainState()));
    expect(r.verdicts.has('deploy.c2')).toBe(false);
    expect(r.verdicts.get('deploy.plain')).toEqual({
      status: 'unresolved',
      detail: 'not CREATE2 and no anchor for contracts.plain',
    });
    expect(r.verdicts.get('invoke.usePlain')).toEqual({
      status: 'unresolved',
      detail: 'depends on deploy.plain: not CREATE2 and no anchor for contracts.plain',
    });
  });

  it('an anchor resolves a contract without CREATE2', async () => {
    const record = recordOf(plainDef, plainState());
    const r = await run(record, {}, { 'contracts.plain': ANCHOR });
    expect(r.verdicts.size).toBe(0);
    expect(r.record.state['deploy.plain'].artifacts.contracts!.plain.address).toBe(ANCHOR);
    expect(record.state['deploy.plain'].artifacts.contracts!.plain.address).toBe(A2);
  });

  it('an anchor wins over create2', async () => {
    const r = await run(recordOf(plainDef, plainState()), {}, { 'contracts.c2': ANCHOR });
    expect(r.record.state['deploy.c2'].artifacts.contracts!.c2.address).toBe(ANCHOR);
    expect(r.verdicts.has('deploy.c2')).toBe(false);
  });

  it('an event-reading invoke is checked, its dependents are not', async () => {
    for (const field of ['var', 'extra', 'factory']) {
      const def = {
        name: 'plan-unresolved',
        version: '1.0.0',
        invoke: {
          a: { target: ['X'], func: 'f', [field]: { x: { event: 'E', arg: 0 } } },
          b: { target: ['X'], func: 'g', args: ['<%= settings.y %>'], depends: ['var.y'] },
        },
        var: { y: { y: '<%= settings.x %>', depends: ['invoke.a'] } },
      } as unknown as RawChainDefinition;
      const r = await run(recordOf(def, { 'invoke.a': {}, 'var.y': { settings: { y: '1' } }, 'invoke.b': {} }));
      expect(r.verdicts.has('invoke.a')).toBe(false);
      expect(r.verdicts.has('var.y')).toBe(false);
      expect(r.verdicts.get('invoke.b')).toEqual({
        status: 'unresolved',
        detail: 'depends on invoke.a: reads an event emitted on the fork',
      });
    }
  });

  describe('a clone', () => {
    const def: RawChainDefinition = {
      name: 'plan-unresolved',
      version: '1.0.0',
      clone: { sub: { source: 'sub:1.0.0' } },
    };
    const nested = {
      imports: {
        sub: {
          ...contracts({ B: A2, A: A1 }),
          imports: { deep: contracts({ C: A3 }) },
        },
      },
    };
    const record = () => recordOf(def, { 'clone.sub': nested });

    it('resolves only when each nested contract has an anchor', async () => {
      const bare = await run(record());
      expect(bare.verdicts.get('clone.sub')).toEqual({
        status: 'unresolved',
        detail:
          'nested package built on the fork, no anchor for imports.sub.contracts.A, imports.sub.contracts.B, ' +
          'imports.sub.imports.deep.contracts.C',
      });

      const some = await run(record(), {}, { 'imports.sub.contracts.A': ANCHOR, 'imports.sub.contracts.B': ANCHOR2 });
      expect((some.verdicts.get('clone.sub') as { detail: string }).detail).toBe(
        'nested package built on the fork, no anchor for imports.sub.imports.deep.contracts.C'
      );

      const all = await run(
        record(),
        {},
        {
          'imports.sub.contracts.A': ANCHOR,
          'imports.sub.contracts.B': ANCHOR2,
          'imports.sub.imports.deep.contracts.C': ANCHOR3,
        }
      );
      expect(all.verdicts.get('clone.sub')).toEqual({
        status: 'unchecked',
        detail: 'nested package: not walked without a record',
      });
      const sub = all.record.state['clone.sub'].artifacts.imports!.sub;
      expect([sub.contracts!.A.address, sub.contracts!.B.address, sub.imports!.deep.contracts!.C.address]).toEqual([
        ANCHOR,
        ANCHOR2,
        ANCHOR3,
      ]);
    });

    it('passes no distrust on once every contract is anchored', async () => {
      const withDep = {
        ...def,
        invoke: { after: { target: ['X'], func: 'f', depends: ['clone.sub'] } },
      } as RawChainDefinition;
      const r = await resolveSynthesis(
        recordOf(withDep, { 'clone.sub': nested, 'invoke.after': {} }),
        new Map(),
        {
          'imports.sub.contracts.A': ANCHOR,
          'imports.sub.contracts.B': ANCHOR2,
          'imports.sub.imports.deep.contracts.C': ANCHOR3,
        },
        CHAIN_ID
      );
      expect(r.verdicts.has('invoke.after')).toBe(false);
    });

    it('a failure inside the nested package is the clone step failing', async () => {
      const r = await run(recordOf(def, {}), { 'clone.sub': 'deploy.inner: boom' });
      expect(r.verdicts.get('clone.sub')).toEqual({
        status: 'unresolved',
        detail: 'did not run on the fork: deploy.inner: boom',
      });
    });
  });

  it('an anchor that no step produces is refused, naming it', async () => {
    const record = recordOf(plainDef, plainState());
    await expect(run(record, {}, { 'contracts.nope': ANCHOR })).rejects.toThrow(
      'anchor contracts.nope: no deploy, router or clone step of the cannonfile produces it'
    );
    await expect(run(record, {}, { 'imports.nope.contracts.X': ANCHOR })).rejects.toThrow(
      'anchor imports.nope.contracts.X: no deploy, router or clone step of the cannonfile produces it'
    );
  });

  it('a step left out by chains gets no verdict and passes nothing on', async () => {
    const def: RawChainDefinition = {
      name: 'plan-unresolved',
      version: '1.0.0',
      deploy: { other: { artifact: 'Other', chains: [1], depends: ['invoke.bad'] } },
      invoke: { bad: { target: ['X'], func: 'f' }, useOther: { target: ['Other'], func: 'f', depends: ['deploy.other'] } },
    };
    // the builder skips the dependent with an error: it is failed, the excluded step is nowhere
    const r = await run(recordOf(def, {}), {
      'invoke.bad': 'boom',
      'invoke.useOther': 'dependency operation not completed: deploy.other',
    });
    expect(r.verdicts.has('deploy.other')).toBe(false);
    expect(r.verdicts.get('invoke.useOther')).toEqual({
      status: 'unresolved',
      detail: 'did not run on the fork: dependency operation not completed: deploy.other',
    });
  });
});
