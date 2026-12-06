import { DeploymentInfo } from '@usecannon/builder';
import { buildFixtureRecord } from './__fixtures__/record';
import { brief, byStep, startWalkChain, VARIANTS, WalkChain, walkRows as walkRecord } from './__fixtures__/walk';
import { HintsModule } from './hints';
import { ChainReader, createChainReader } from './read';
import { Verdict } from './rows';
import { WalkOptions } from './walk';

// verdicts known before any read (`WalkOptions.verdicts`), as a run without a record passes them to the walk
describe('walkRecord', () => {
  let chain: WalkChain;
  let url: string;
  let main: WalkChain['main'];
  let baseBlock: bigint;

  const opts = (over: Partial<WalkOptions> = {}) => chain.opts(over);
  const edited = (edit: (r: DeploymentInfo) => void) => chain.edited(edit);

  beforeAll(async () => {
    chain = await startWalkChain();
    ({ url, main, baseBlock } = chain);
  }, 60000);

  afterAll(() => chain?.stop());

  describe('known verdicts', () => {
    const unresolved = { status: 'unresolved', detail: 'known before any read' } as const;
    const verdictsOf = (...entries: [string, Verdict][]) => new Map<string, Verdict>(entries);
    /** a reader that records every call it is asked for */
    const spied = (reader: ChainReader, asked: string[]): ChainReader => ({
      blockNumber: reader.blockNumber,
      call: (address, fn, args) => {
        asked.push(`call ${fn.name}`);
        return reader.call(address, fn, args);
      },
      getCode: (address) => {
        asked.push('getCode');
        return reader.getCode(address);
      },
      getTransaction: (hash) => reader.getTransaction(hash),
    });

    it('a step with a verdict is one row with that verdict and no read for it; an unchecked verdict comes out as is', async () => {
      const asked: string[] = [];
      const verdicts = verdictsOf(
        ['invoke.setValue', unresolved],
        ['invoke.setLimit', { status: 'unchecked', detail: 'kept as is' }]
      );
      const reader = spied(await createChainReader(url, { block: baseBlock }), asked);
      const rows = await walkRecord(main.record, 'root', await opts({ reader, verdicts }));
      expect(byStep(rows, 'invoke.setValue').map(brief)).toEqual([
        { step: 'invoke.setValue', kind: 'invoke', status: 'unresolved', rule: undefined, detail: unresolved.detail },
      ]);
      expect(byStep(rows, 'invoke.setLimit').map(brief)).toEqual([
        { step: 'invoke.setLimit', kind: 'invoke', status: 'unchecked', rule: undefined, detail: 'kept as is' },
      ]);
      expect(asked).not.toContain('call getValue');
      expect(asked).not.toContain('call getLimit');
      // the other steps are read as without verdicts
      expect(byStep(rows, 'invoke.setDelay')[0].status).toBe('in-sync');
    });

    it('a verdict wins over never executed too, and a step with a verdict reads no bytecode', async () => {
      const asked: string[] = [];
      const record = edited((r) => delete r.state['invoke.setValue']);
      const verdicts = verdictsOf(['invoke.setValue', unresolved], ['deploy.fixture', unresolved]);
      const reader = spied(await createChainReader(url, { block: baseBlock }), asked);
      const rows = await walkRecord(record, 'root', await opts({ reader, verdicts }));
      expect(byStep(rows, 'invoke.setValue').map((r) => r.status)).toEqual(['unresolved']);
      expect(byStep(rows, 'deploy.fixture').map((r) => r.status)).toEqual(['unresolved']);
      expect(asked).not.toContain('getCode');
    });

    it('a step excluded by chains gives no row even with a verdict for it', async () => {
      const verdicts = verdictsOf(['invoke.otherChain', unresolved]);
      const variants = await buildFixtureRecord(url, VARIANTS);
      const rows = await walkRecord(
        variants.record,
        'root',
        await opts({ readBlob: variants.readBlob, reader: await createChainReader(url), verdicts })
      );
      expect(byStep(rows, 'invoke.otherChain')).toEqual([]);
    });

    it('a step whose config does not render gives its known verdict, not a render error', async () => {
      const record = edited((r) => {
        (r.def.invoke as Record<string, Record<string, unknown>>).setValue.args = ['<%= settings.missing.deep %>'];
      });
      const without = await walkRecord(record, 'root', await opts());
      expect(byStep(without, 'invoke.setValue')[0].detail).toMatch(/^render: /);
      const verdicts = verdictsOf(['invoke.setValue', unresolved]);
      const rows = await walkRecord(record, 'root', await opts({ verdicts }));
      expect(byStep(rows, 'invoke.setValue').map(brief)).toEqual([
        { step: 'invoke.setValue', kind: 'invoke', status: 'unresolved', rule: undefined, detail: unresolved.detail },
      ]);
    });

    it('a step the hints skip stays skipped even with a verdict for it', async () => {
      const hints: HintsModule = { skip: ['invoke.init'] };
      const verdicts = verdictsOf(['invoke.init', unresolved]);
      const rows = await walkRecord(main.record, 'root', await opts({ hints, verdicts }));
      expect(byStep(rows, 'invoke.init').map((r) => r.status)).toEqual(['skipped']);
    });
  });
});
