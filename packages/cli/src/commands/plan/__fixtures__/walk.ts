import _ from 'lodash';
import * as viem from 'viem';
import { DeploymentInfo, RawChainDefinition } from '@usecannon/builder';
import { runRpc } from '../../../rpc';
import { createChainReader } from '../read';
import { toRows } from '../rows';
import { StepResult } from '../types';
import { walkRecord, WalkOptions } from '../walk';
import fixture from './PlanFixture.json';
import { buildFixtureRecord } from './record';

// Test-only: the chain, the package and the helpers the walk test files share.

export const CHAIN_ID = 13370;
export const OWNER = viem.getAddress('0x0000000000000000000000000000000000000b0b');
export const ADDRESS_A = viem.getAddress('0x00000000000000000000000000000000000a11ce');
export const THING = viem.padHex('0x2a', { size: 32 });
const abi = fixture.abi as viem.Abi;
export const VALUE_ABI = abi.filter((f) => f.type === 'function' && (f.name === 'setValue' || f.name === 'getValue'));

export const DEF: RawChainDefinition = {
  name: 'plan-walk',
  version: '1.0.0',
  deploy: { fixture: { artifact: 'PlanFixture', args: [OWNER] } },
  invoke: {
    setValue: { target: ['fixture'], func: 'setValue', args: ['42'] },
    setLimit: { target: ['fixture'], func: 'setLimit', args: ['7', '5'] },
    allowA: { target: ['fixture'], func: 'addToAllowlist', args: [ADDRESS_A] },
    setDelay: { target: ['fixture'], func: 'setDelay', args: ['0'] },
    init: { target: ['fixture'], func: 'initializeThing', args: [THING] },
  },
};

export const VARIANTS: RawChainDefinition = {
  name: 'plan-walk-variants',
  version: '1.0.0',
  deploy: {
    fixture: { artifact: 'PlanFixture', args: [OWNER] },
    fixture2: { artifact: 'PlanFixture', args: [ADDRESS_A] },
  },
  invoke: {
    setDelay: { target: ['fixture', 'fixture2'], func: 'setDelay', args: ['0'] },
    byJsonAbi: {
      target: ['<%= contracts.fixture2.address %>'],
      abi: JSON.stringify(VALUE_ABI),
      func: 'setValue',
      args: ['43'],
    },
    byPathAbi: {
      target: ['<%= contracts.fixture2.address %>'],
      abi: 'fixture2',
      func: 'setLimit(uint128,uint256)',
      args: ['8', '6'],
    },
    otherChain: { target: ['fixture'], func: 'setValue', args: ['44'], chains: [1] },
  },
};

// the rows of the walk alone: the (enumeration) rows that linking adds after them are not what these tests are about
export const walkRows = async (...a: Parameters<typeof walkRecord>) =>
  toRows(await walkRecord(...a)).filter((r) => r.step !== '(enumeration)');

export const brief = (r: StepResult) => ({
  step: r.step,
  kind: r.kind,
  status: r.status,
  rule: r.check?.rule,
  detail: r.detail,
});
export const byStep = (rows: StepResult[], step: string) => rows.filter((r) => r.step === step);

export interface WalkChain {
  url: string;
  /** `DEF`, built on the node */
  main: Awaited<ReturnType<typeof buildFixtureRecord>>;
  /** the head right after the build of `main` */
  baseBlock: bigint;
  /** walk options on `main`, read at `baseBlock` */
  opts(over?: Partial<WalkOptions>): Promise<WalkOptions>;
  /** a deep copy of the record of `main`, edited */
  edited(edit: (r: DeploymentInfo) => void): DeploymentInfo;
  stop(): Promise<void>;
}

/** A node of `runRpc` on `CHAIN_ID` with `DEF` built on it. */
export async function startWalkChain(): Promise<WalkChain> {
  const node = await runRpc({ port: 0, chainId: CHAIN_ID });
  const stop = () =>
    new Promise<void>((resolve) => {
      if (node.exitCode !== null || node.signalCode !== null) return resolve();
      node.once('exit', () => resolve());
      node.kill('SIGTERM');
    });
  try {
    const url = node.host;
    const main = await buildFixtureRecord(url, DEF);
    const baseBlock = await viem.createPublicClient({ transport: viem.http(url) }).getBlockNumber();
    return {
      url,
      main,
      baseBlock,
      opts: async (over = {}) => ({
        chainId: CHAIN_ID,
        reader: await createChainReader(url, { block: baseBlock }),
        readBlob: main.readBlob,
        hints: {},
        depth: Infinity,
        bytecode: true,
        ...over,
      }),
      edited(edit) {
        const r = _.cloneDeep(main.record);
        edit(r);
        return r;
      },
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
