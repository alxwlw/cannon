import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as viem from 'viem';
import { RawChainDefinition } from '@usecannon/builder';
import { spawnAnvil } from './__fixtures__/anvil';
import {
	buildFixtureRecord,
	fixtureSources,
	fixtureStorage,
	ContentLoader,
} from './__fixtures__/record';
import { SAFE_OWNERS, deploySafe, installSafe141 } from './__fixtures__/safe';
import { deployTimelock } from './__fixtures__/timelock';
import { plan, PlanOptions } from './index';
import { toMarkdown } from './report';
import { operationSalt } from './safe/timelock';
import type { TimelockStage } from './safe/types';

const CHAIN_ID = 13370;
const NAME = 'plan-timelock-record';
const PARTIAL_WARNING = '**The record is partial.**';

// What `plan()` hands `planSafe` from the record it read: the state for the salt and the status for the warning.
// The record holds `invoke.setValue` (41); the cannonfile changes it to 42, so the timelock operation has a step with
// earlier transactions. Test 2 republishes the record as partial, so it runs after 1.
describe('cannon plan --safe --timelock: what plan() passes from the record', () => {
	let tmp: string;
	let live: { url: string; stop(): Promise<void> };
	let safe: viem.Address;
	let timelock: viem.Address;
	let cannonfile: string;
	let built: Awaited<ReturnType<typeof buildFixtureRecord>>;
	let storage: ReturnType<typeof fixtureStorage>;

	const run = async () => {
		const options: PlanOptions = {
			packageRef: `${NAME}:1.0.0`,
			bytecode: true,
			cannonfile,
			safe,
			timelock,
		};
		return plan(options, await fixtureSources(live.url, storage));
	};

	beforeAll(async () => {
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-plan-timelock-record-'));
		live = await spawnAnvil({ chainId: CHAIN_ID });
		await installSafe141(live.url);
		safe = await deploySafe(live.url, {
			owners: SAFE_OWNERS.slice(0, 3).map((o) => o.address),
			threshold: 2,
			saltNonce: 72n,
		});
		timelock = await deployTimelock(live.url, {
			minDelay: 3600n,
			proposers: [safe],
			executors: [safe],
		});
		const raw: RawChainDefinition = {
			name: NAME,
			version: '1.0.0',
			deploy: { fixture: { artifact: 'PlanFixture', args: [safe], create2: true } },
			invoke: { setValue: { target: ['fixture'], func: 'setValue', args: ['41'] } },
		};
		storage = fixtureStorage();
		built = await buildFixtureRecord(live.url, raw, storage);

		cannonfile = path.join(tmp, 'cannonfile.toml');
		await fs.writeFile(
			cannonfile,
			[
				`name = "${NAME}"`,
				'version = "1.0.0"',
				'[deploy.fixture]',
				'artifact = "PlanFixture"',
				`args = ["${safe}"]`,
				'create2 = true',
				'[invoke.setValue]',
				'target = ["fixture"]',
				'func = "setValue"',
				'args = ["42"]',
				'',
			].join('\n'),
		);
	}, 180_000);

	afterAll(async () => {
		try {
			await live?.stop();
		} finally {
			if (tmp) await fs.rm(tmp, { recursive: true, force: true });
		}
	}, 60_000);

	it('the salt of a step already in the record comes from the record state, and a complete record has no warning', async () => {
		const report = await run();
		expect(report.safe?.errors).toEqual([]);
		const op = report.safe!.stages[0] as TimelockStage;
		expect(op.kind).toBe('timelock');
		expect(op.calls.map((c) => c.step)).toEqual(['invoke.setValue']);
		expect(op.salt).toBe(operationSalt(['invoke.setValue'], built.record.state));
		expect(op.salt).not.toBe(operationSalt(['invoke.setValue'], {}));
		expect(report.safe!.partialRecord).toBe(false);
		expect(toMarkdown(report)).not.toContain(PARTIAL_WARNING);
	}, 180_000);

	it('a record written by a partial build: partialRecord, and the warning directly under ## Safe', async () => {
		const loader = storage.loader as ContentLoader;
		const url = await loader.put({ ...built.record, status: 'partial' });
		await storage.registry.publish([`${NAME}:1.0.0@main`], CHAIN_ID, url!, '');
		const report = await run();
		expect(report.safe!.partialRecord).toBe(true);
		expect(toMarkdown(report)).toContain(`## Safe\n\n${PARTIAL_WARNING}`);
	}, 180_000);
});
