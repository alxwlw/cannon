import * as viem from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import SafeArtifact from '@safe-global/safe-contracts/build/artifacts/contracts/Safe.sol/Safe.json';
import FactoryArtifact from '@safe-global/safe-contracts/build/artifacts/contracts/proxies/SafeProxyFactory.sol/SafeProxyFactory.json';
import MultiSendCallOnlyArtifact from '@safe-global/safe-contracts/build/artifacts/contracts/libraries/MultiSendCallOnly.sol/MultiSendCallOnly.json';
import HandlerArtifact from '@safe-global/safe-contracts/build/artifacts/contracts/handler/CompatibilityFallbackHandler.sol/CompatibilityFallbackHandler.json';
import { multiSendCandidates } from '../safe/abi';
import type { SafeBatchStage, SafeTx } from '../safe/types';
import { FIXTURE_ACCOUNT, fixtureClients } from './record';

const MNEMONIC = 'test test test test test test test test test test test junk';

/** Test-only. Owners of the test Safes: accounts 1…4 of the anvil mnemonic. Account 0 is `FIXTURE_ACCOUNT`, it pays for gas. */
export const SAFE_OWNERS: viem.HDAccount[] = [1, 2, 3, 4].map((addressIndex) =>
	mnemonicToAccount(MNEMONIC, { addressIndex }),
);

// canonical addresses of Safe 1.4.1 (safe-deployments 1.37.68)
export const SAFE_141_SINGLETON: viem.Address = '0x41675C099F32341bf84BFc5382aF534df5C7461a';
export const SAFE_141_FACTORY: viem.Address = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67';
export const SAFE_141_FALLBACK_HANDLER: viem.Address = '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99';

const SETUP_ABI = viem.parseAbi([
	'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
] as const);
const FACTORY_ABI = viem.parseAbi([
	'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
	'event ProxyCreation(address indexed proxy, address singleton)',
] as const);

function client(url: string) {
	return viem
		.createWalletClient({ account: FIXTURE_ACCOUNT, transport: viem.http(url) })
		.extend(viem.publicActions);
}

/** Test-only. Puts the runtime code of Safe 1.4.1, its factory, `MultiSendCallOnly` and the fallback handler at their canonical addresses. */
export async function installSafe141(url: string): Promise<void> {
	const c = client(url);
	const code: [viem.Address, string][] = [
		[SAFE_141_SINGLETON, SafeArtifact.deployedBytecode],
		[SAFE_141_FACTORY, FactoryArtifact.deployedBytecode],
		[multiSendCandidates('1.4.1')[0], MultiSendCallOnlyArtifact.deployedBytecode],
		[SAFE_141_FALLBACK_HANDLER, HandlerArtifact.deployedBytecode],
	];
	for (const [address, bytecode] of code) {
		await c.request({ method: 'anvil_setCode', params: [address, bytecode as viem.Hex] } as never);
	}
}

/** Test-only. A Safe proxy of the 1.4.1 singleton, created by `FIXTURE_ACCOUNT`; the address is from `ProxyCreation`. */
export async function deploySafe(
	url: string,
	a: {
		owners: viem.Address[];
		threshold: number;
		fallbackHandler?: viem.Address;
		saltNonce?: bigint;
	},
): Promise<viem.Address> {
	const c = client(url);
	const initializer = viem.encodeFunctionData({
		abi: SETUP_ABI,
		functionName: 'setup',
		args: [
			a.owners,
			BigInt(a.threshold),
			viem.zeroAddress,
			'0x',
			a.fallbackHandler ?? viem.zeroAddress,
			viem.zeroAddress,
			0n,
			viem.zeroAddress,
		],
	});
	const hash = await c.writeContract({
		chain: null,
		address: SAFE_141_FACTORY,
		abi: FACTORY_ABI,
		functionName: 'createProxyWithNonce',
		args: [SAFE_141_SINGLETON, initializer, a.saltNonce ?? 0n],
	});
	const receipt = await c.waitForTransactionReceipt({ hash });
	const events = viem.parseEventLogs({
		abi: FACTORY_ABI,
		eventName: 'ProxyCreation',
		logs: receipt.logs,
	});
	if (events.length !== 1)
		throw new Error(`expected one ProxyCreation event, got ${events.length}`);
	return events[0].args.proxy;
}

const SAFE_TX_TYPES = {
	SafeTx: [
		{ name: 'to', type: 'address' },
		{ name: 'value', type: 'uint256' },
		{ name: 'data', type: 'bytes' },
		{ name: 'operation', type: 'uint8' },
		{ name: 'safeTxGas', type: 'uint256' },
		{ name: 'baseGas', type: 'uint256' },
		{ name: 'gasPrice', type: 'uint256' },
		{ name: 'gasToken', type: 'address' },
		{ name: 'refundReceiver', type: 'address' },
		{ name: 'nonce', type: 'uint256' },
	],
} as const;

/** Test-only. An EIP-712 signature of the Safe transaction, v 27/28. */
export async function signSafeTx(
	owner: viem.HDAccount,
	a: { chainId: number; safe: viem.Address; tx: SafeTx },
): Promise<viem.Hex> {
	return owner.signTypedData({
		domain: { chainId: a.chainId, verifyingContract: a.safe },
		types: SAFE_TX_TYPES,
		primaryType: 'SafeTx',
		message: a.tx,
	});
}

/** Test-only. An `eth_sign` signature: the owner signs the prefixed hash, and v is raised by 4 (31/32). */
export async function ethSignSafeTx(
	owner: viem.HDAccount,
	safeTxHash: viem.Hex,
): Promise<viem.Hex> {
	const sig = await owner.signMessage({ message: { raw: safeTxHash } });
	const v = viem.hexToNumber(viem.slice(sig, 64, 65));
	return viem.concat([viem.slice(sig, 0, 64), viem.numberToHex(v + 4, { size: 1 })]);
}

/** Test-only. A signature of an owner that approved the hash on chain: r = owner, s = 0, v = 1. */
export function approvedSignature(owner: viem.Address): viem.Hex {
	return viem.concat([viem.pad(owner, { size: 32 }), viem.numberToHex(0, { size: 32 }), '0x01']);
}

/** Test-only. An EIP-1271 signature of a contract owner: r = owner, s = 65, v = 0, then the length and `inner`. */
export function contractSignature(contractOwner: viem.Address, inner: viem.Hex): viem.Hex {
	return viem.concat([
		viem.pad(contractOwner, { size: 32 }),
		viem.numberToHex(65, { size: 32 }),
		'0x00',
		viem.numberToHex(viem.size(inner), { size: 32 }),
		inner,
	]);
}

const EXEC_ABI = viem.parseAbi([
	'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)',
] as const);

// the Safe checks signatures in ascending order of the owner address
const joinSignatures = (sigs: { signer: viem.Address; sig: viem.Hex }[]): viem.Hex =>
	viem.concat(
		[...sigs].sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1)).map((s) => s.sig),
	);

/** Test-only. The Safe transaction of a batch the command printed. */
export const toTx = (b: SafeBatchStage): SafeTx => ({
	to: b.tx.to as viem.Address,
	value: BigInt(b.tx.value),
	data: b.tx.data as viem.Hex,
	operation: b.tx.operation,
	safeTxGas: BigInt(b.tx.safeTxGas),
	baseGas: BigInt(b.tx.baseGas),
	gasPrice: BigInt(b.tx.gasPrice),
	gasToken: b.tx.gasToken as viem.Address,
	refundReceiver: b.tx.refundReceiver as viem.Address,
	nonce: BigInt(b.tx.nonce),
});

/** Test-only. Signs the batch by `owners` and executes it on the chain from `FIXTURE_ACCOUNT`. */
export async function execBatch(
	url: string,
	chainId: number,
	safe: viem.Address,
	batch: SafeBatchStage,
	owners: viem.HDAccount[],
): Promise<viem.TransactionReceipt> {
	const { pub, wallet } = fixtureClients(url, chainId);
	const t = toTx(batch);
	const signatures = joinSignatures(
		await Promise.all(
			owners.map(async (o) => ({
				signer: o.address,
				sig: await signSafeTx(o, { chainId, safe, tx: t }),
			})),
		),
	);
	const hash = await wallet.writeContract({
		address: safe,
		abi: EXEC_ABI,
		functionName: 'execTransaction',
		args: [
			t.to,
			t.value,
			t.data,
			t.operation,
			t.safeTxGas,
			t.baseGas,
			t.gasPrice,
			t.gasToken,
			t.refundReceiver,
			signatures,
		],
	});
	return pub.waitForTransactionReceipt({ hash });
}
