import * as viem from 'viem';
import type { SafeVersion } from './types';

/** Minimal Safe ABI (names and types as in Safe 1.4.1; 1.3.0 has the same fragments). */
export const SAFE_ABI = viem.parseAbi([
	'function VERSION() view returns (string)',
	'function getThreshold() view returns (uint256)',
	'function getOwners() view returns (address[])',
	'function nonce() view returns (uint256)',
	'function domainSeparator() view returns (bytes32)',
	'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
	'function encodeTransactionData(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes)',
	'function checkNSignatures(bytes32 dataHash, bytes data, bytes signatures, uint256 requiredSignatures) view',
	'function approvedHashes(address owner, bytes32 hash) view returns (uint256)',
] as const);

export const MULTI_SEND_ABI = viem.parseAbi([
	'function multiSend(bytes transactions) payable',
] as const);

/** The TimelockController fragments the plan reads and encodes (OpenZeppelin 4.x and 5.x share them). */
export const TIMELOCK_ABI = viem.parseAbi([
	'function getMinDelay() view returns (uint256)',
	'function PROPOSER_ROLE() view returns (bytes32)',
	'function EXECUTOR_ROLE() view returns (bytes32)',
	'function hasRole(bytes32 role, address account) view returns (bool)',
	'function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) pure returns (bytes32)',
	'function isOperationPending(bytes32 id) view returns (bool)',
	'function isOperationReady(bytes32 id) view returns (bool)',
	'function isOperationDone(bytes32 id) view returns (bool)',
	'function getTimestamp(bytes32 id) view returns (uint256)',
	'function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)',
	'function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable',
] as const);

export const SAFE_TX_TYPEHASH: viem.Hex =
	'0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8';
export const DOMAIN_SEPARATOR_TYPEHASH: viem.Hex =
	'0x47e79534a245952e8b16893a336b85a3d9ea9fa8c573f3d803afb92a79469218';

// MultiSendCallOnly addresses from safe-deployments 1.37.68
const MULTI_SEND_CALL_ONLY: Record<SafeVersion, viem.Address[]> = {
	'1.3.0': [
		'0x40A2aCCbd92BCA938b02010E17A5b8929b49130D',
		'0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B',
	],
	'1.4.1': ['0x9641d764fc13c8B624c04430C7356C1C7C8102e2'],
};

/** Candidate MultiSendCallOnly addresses of a Safe version; the canonical one is first. */
export function multiSendCandidates(version: SafeVersion): viem.Address[] {
	return [...MULTI_SEND_CALL_ONLY[version]];
}
