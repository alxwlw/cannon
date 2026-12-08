import * as viem from 'viem';
import TimelockArtifact from '@openzeppelin/contracts/build/contracts/TimelockController.json';
import { fixtureClients } from './record';

/**
 * Test-only. Deploys an OpenZeppelin `TimelockController` (5.x) from `FIXTURE_ACCOUNT` with `admin` = zero address, so
 * the roles are only those of the constructor. An address in `executors` that is the zero address opens EXECUTOR_ROLE.
 */
export async function deployTimelock(
	url: string,
	o: { minDelay: bigint; proposers: viem.Address[]; executors: viem.Address[] },
): Promise<viem.Address> {
	const chainId = await viem.createPublicClient({ transport: viem.http(url) }).getChainId();
	const { pub, wallet } = fixtureClients(url, chainId);
	const hash = await wallet.deployContract({
		abi: TimelockArtifact.abi as viem.Abi,
		bytecode: TimelockArtifact.bytecode as viem.Hex,
		args: [o.minDelay, o.proposers, o.executors, viem.zeroAddress],
	});
	const receipt = await pub.waitForTransactionReceipt({ hash });
	if (!receipt.contractAddress) throw new Error('the timelock deployment has no contract address');
	return viem.getAddress(receipt.contractAddress);
}
