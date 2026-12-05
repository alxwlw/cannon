import _ from 'lodash';
import * as viem from 'viem';
import { ChainArtifacts, ChainDefinition, DeploymentInfo, RawChainDefinition } from '@usecannon/builder';
import { recordContext, recordedState, stepContexts, StepContext } from './context';

const CHAIN_ID = 13370;

const ADDRESS_ONE = viem.getAddress('0x0000000000000000000000000000000000000001');
const ADDRESS_TWO = viem.getAddress('0x0000000000000000000000000000000000000002');
const ADDRESS_SIDE = viem.getAddress('0x0000000000000000000000000000000000000003');
const ADDRESS_GONE = viem.getAddress('0x0000000000000000000000000000000000000004');

const DEF: RawChainDefinition = {
  name: 'plan-context',
  version: '1.0.0',
  var: { a: { x: '1' } },
  deploy: {
    one: { artifact: 'One', depends: ['var.a'] },
    two: { artifact: 'Two', depends: ['deploy.one'] },
    side: { artifact: 'Side' },
  },
  invoke: { call: { target: ['two'], func: 'f', depends: ['deploy.two'] } },
};

const artifactsOf = (name: string, address: viem.Address) =>
  ({ contracts: { [name]: { address } } } as unknown as ChainArtifacts);

const recordOf = (omit: string[] = []): DeploymentInfo => {
  // the keys go in the reverse of any topological order
  const all: Record<string, ChainArtifacts> = {
    'invoke.call': {} as ChainArtifacts,
    'deploy.side': artifactsOf('Side', ADDRESS_SIDE),
    'deploy.two': artifactsOf('Two', ADDRESS_TWO),
    'deploy.one': artifactsOf('One', ADDRESS_ONE),
    'var.a': { settings: { x: '1' } } as unknown as ChainArtifacts,
  };
  const state: DeploymentInfo['state'] = {};
  for (const [k, artifacts] of Object.entries(all)) {
    if (!omit.includes(k)) state[k] = { artifacts, hash: `hash-${k}`, version: 1 };
  }
  return {
    generator: 'cannon plan-context',
    timestamp: 0,
    def: DEF,
    state,
    meta: {},
    options: {},
    miscUrl: '',
  } as DeploymentInfo;
};

const drain = async (it: AsyncIterable<StepContext>): Promise<StepContext[]> => {
  const out: StepContext[] = [];
  for await (const s of it) out.push(s);
  return out;
};

const walk = (record: DeploymentInfo) => drain(stepContexts(new ChainDefinition(DEF), record, CHAIN_ID));
const byStep = (steps: StepContext[], name: string) => steps.find((s) => s.step === name)!;

describe('stepContexts', () => {
  it('yields the steps of def in its topological order, not in the order of record.state', async () => {
    const record = recordOf();
    const steps = await walk(record);
    expect(Object.keys(record.state)).not.toEqual(new ChainDefinition(DEF).topologicalActions);
    expect(steps.map((s) => s.step)).toEqual(new ChainDefinition(DEF).topologicalActions);
  });

  it("a step's context holds its dependencies' artifacts, transitively, and its own", async () => {
    const steps = await walk(recordOf());
    expect(_.mapValues(byStep(steps, 'invoke.call').ctx.contracts, (c) => c.address)).toEqual({
      One: ADDRESS_ONE,
      Two: ADDRESS_TWO,
    });
    expect(_.mapValues(byStep(steps, 'deploy.two').ctx.contracts, (c) => c.address)).toEqual({
      One: ADDRESS_ONE,
      Two: ADDRESS_TWO,
    });
  });

  it('a step does not see the artifacts of steps it does not depend on', async () => {
    const steps = await walk(recordOf());
    expect(Object.keys(byStep(steps, 'deploy.two').ctx.contracts)).not.toContain('Side');
    expect(Object.keys(byStep(steps, 'deploy.side').ctx.contracts)).toEqual(['Side']);
  });

  it('a recorded step without artifacts is one that produced nothing', async () => {
    const record = recordOf();
    delete (record.state['deploy.one'] as { artifacts?: unknown }).artifacts;
    const steps = await walk(record);
    expect(byStep(steps, 'deploy.one').recorded).toBeDefined();
    expect(byStep(steps, 'deploy.one').own).toEqual({});
    for (const s of steps) expect(Object.keys(s.ctx.contracts)).not.toContain('One');
  });

  it('a record without state: every step unrecorded', async () => {
    const record = { ...recordOf(), state: undefined } as unknown as DeploymentInfo;
    const steps = await walk(record);
    expect(steps).toHaveLength(5);
    for (const s of steps) {
      expect(s.recorded).toBeUndefined();
      expect(s.own).toEqual({});
      expect(s.ctx.contracts).toEqual({});
    }
  });

  it('a step below an unrecorded dependency sees the artifacts above it', async () => {
    const steps = await walk(recordOf(['deploy.two']));
    const contracts = byStep(steps, 'invoke.call').ctx.contracts;
    expect(Object.keys(contracts)).toContain('One');
    expect(Object.keys(contracts)).not.toContain('Two');
  });

  it('leaves the record as it was', async () => {
    const record = recordOf();
    delete (record.state['deploy.one'] as { artifacts?: unknown }).artifacts;
    const before = _.cloneDeep(record);
    await walk(record);
    expect(record).toEqual(before);
    expect('artifacts' in record.state['deploy.one']).toBe(false);
  });
});

describe('recordedState', () => {
  it('gives every step artifacts and a record without state none', () => {
    expect(recordedState({ ...recordOf(), state: undefined } as unknown as DeploymentInfo)).toEqual({});

    const record = recordOf();
    delete (record.state['deploy.one'] as { artifacts?: unknown }).artifacts;
    const state = recordedState(record);
    expect(state['deploy.one'].artifacts).toEqual({});
    expect(state['deploy.one'].hash).toBe('hash-deploy.one');
    expect(state['deploy.two'].artifacts).toEqual(artifactsOf('Two', ADDRESS_TWO));
    expect(state).not.toBe(record.state);
  });
});

describe('recordContext', () => {
  const addresses = async (record: DeploymentInfo) =>
    _.mapValues((await recordContext(new ChainDefinition(DEF), record, CHAIN_ID)).contracts, (c) => c.address);

  it('holds the artifacts of every recorded step, declared in def or not', async () => {
    const record = recordOf();
    record.state['invoke.gone'] = { artifacts: artifactsOf('Gone', ADDRESS_GONE), hash: 'hash-invoke.gone', version: 1 };
    expect(await addresses(record)).toEqual({
      One: ADDRESS_ONE,
      Two: ADDRESS_TWO,
      Side: ADDRESS_SIDE,
      Gone: ADDRESS_GONE,
    });
  });

  it('a recorded step without artifacts does not break it', async () => {
    const record = recordOf();
    delete (record.state['deploy.one'] as { artifacts?: unknown }).artifacts;
    expect(await addresses(record)).toEqual({ Two: ADDRESS_TWO, Side: ADDRESS_SIDE });
  });
});
