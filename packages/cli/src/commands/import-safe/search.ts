import * as viem from 'viem';
import { CALL_EXECUTED } from './slice';

/** blocks per `eth_getLogs` request: many RPCs cap the range, and days pass between `plan` and the import */
export const LOG_WINDOW = 10_000n;

const EXECUTION_SUCCESS = viem.toEventSelector('ExecutionSuccess(bytes32,uint256)');
const EXECUTION_FAILURE = viem.toEventSelector('ExecutionFailure(bytes32,uint256)');

export interface Finder {
	/** the transaction that executed the Safe batch with this hash, and whether its calls ran */
	safeExecution(
		safe: viem.Address,
		safeTxHash: viem.Hex,
	): Promise<{ txHash: viem.Hex; success: boolean } | null>;
	/** the transaction that emitted `CallExecuted` for the operation, whoever sent it */
	operationExecution(timelock: viem.Address, id: viem.Hex): Promise<viem.Hex | null>;
}

type RawLog = { topics: viem.Hex[]; data: viem.Hex; transactionHash: viem.Hex | null };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Safe 1.4.1 indexes the hash (topic1); older versions put it in the first word of `data`. topic0 is the same. */
function hashOf(log: RawLog): string {
	return log.topics.length >= 2 ? log.topics[1] : log.data.slice(0, 66);
}

/**
 * Searches from block `fromBlock` to the head in windows of `LOG_WINDOW`, upwards, and stops at the first match.
 * The head is read once, at the first search.
 */
export function createFinder(
	client: Pick<viem.PublicClient, 'request' | 'getBlockNumber'>,
	fromBlock: bigint,
): Finder {
	let head: Promise<bigint> | undefined;

	async function firstLog(
		address: viem.Address,
		topics: (viem.Hex | viem.Hex[])[],
		isMatch: (log: RawLog) => boolean,
	): Promise<RawLog | null> {
		head ??= client.getBlockNumber();
		const last = await head;
		for (let from = fromBlock; from <= last; from += LOG_WINDOW) {
			const to = from + LOG_WINDOW - 1n < last ? from + LOG_WINDOW - 1n : last;
			const logs = (await client.request({
				method: 'eth_getLogs',
				params: [
					{
						address,
						topics: topics as viem.Hex[],
						fromBlock: viem.numberToHex(from),
						toBlock: viem.numberToHex(to),
					},
				],
			})) as RawLog[];
			const hit = logs.find(isMatch);
			if (hit) return hit;
		}
		return null;
	}

	return {
		async safeExecution(safe, safeTxHash) {
			const log = await firstLog(safe, [[EXECUTION_SUCCESS, EXECUTION_FAILURE]], (l) =>
				same(hashOf(l), safeTxHash),
			);
			if (!log?.transactionHash) return null;
			return { txHash: log.transactionHash, success: same(log.topics[0], EXECUTION_SUCCESS) };
		},
		async operationExecution(timelock, id) {
			const log = await firstLog(timelock, [CALL_EXECUTED, id], () => true);
			return log?.transactionHash ?? null;
		},
	};
}
