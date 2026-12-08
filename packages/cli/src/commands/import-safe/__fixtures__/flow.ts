import _ from 'lodash';
import type * as viem from 'viem';
import type { RawChainDefinition } from '@usecannon/builder';
import { spawnAnvil } from '../../plan/__fixtures__/anvil';
import { SAFE_OWNERS, deploySafe, installSafe141 } from '../../plan/__fixtures__/safe';
import { deployTimelock } from '../../plan/__fixtures__/timelock';

/** the delay of the timelock of `startFlow`, in seconds */
export const FLOW_MIN_DELAY = 3600n;

/**
 * Test-only. A node of its own with a Safe 1.4.1 (2 of 3, on the first three of `SAFE_OWNERS`) and an OpenZeppelin 5.x
 * timelock whose proposer and executor are that Safe.
 */
export async function startFlow(chainId: number): Promise<{
	live: { url: string; stop(): Promise<void> };
	safe: viem.Address;
	timelock: viem.Address;
	owners: viem.HDAccount[];
}> {
	const live = await spawnAnvil({ chainId });
	try {
		const owners = SAFE_OWNERS.slice(0, 3);
		await installSafe141(live.url);
		const safe = await deploySafe(live.url, {
			owners: owners.map((o) => o.address),
			threshold: 2,
			saltNonce: 91n,
		});
		const timelock = await deployTimelock(live.url, {
			minDelay: FLOW_MIN_DELAY,
			proposers: [safe],
			executors: [safe],
		});
		return { live, safe, timelock, owners };
	} catch (err) {
		await live.stop();
		throw err;
	}
}

/**
 * The definition of the flow: a `SafeFlowFixture` and four invokes in a chain of `depends`, each with the `from` that
 * makes its call: two by the Safe, one by the timelock, one by the EOA. The sections of `extra` are merged into it.
 */
export function flowDef(o: {
	name: string;
	safe: viem.Address;
	timelock: viem.Address;
	eoa: viem.Address;
	extra?: Partial<RawChainDefinition>;
}): RawChainDefinition {
	const call = (func: string, value: string, from: viem.Address, depends: string[]) => ({
		target: ['flow'] as [string],
		func,
		args: [value],
		from,
		depends,
	});
	const def: RawChainDefinition = {
		name: o.name,
		version: '1.0.0',
		deploy: {
			flow: {
				artifact: 'SafeFlowFixture',
				args: [o.timelock, o.safe],
				from: o.eoa,
			},
		},
		invoke: {
			bySafe: call('setBySafe', '11', o.safe, ['deploy.flow']),
			bySafeAgain: call('setBySafe', '12', o.safe, ['invoke.bySafe']),
			byOwner: call('setByOwner', '22', o.timelock, ['invoke.bySafeAgain']),
			after: call('setAfter', '33', o.eoa, ['invoke.byOwner']),
		},
	};
	return _.merge(def, o.extra ?? {});
}
