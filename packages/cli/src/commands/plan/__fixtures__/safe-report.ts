import type {
	SafeBatchStage,
	SafeReport,
	SignatureRow,
	SignerStage,
	TimelockStage,
} from '../safe/types';

export const SAFE = '0x41675C099F32341bf84BFc5382aF534df5C7461a';
export const OWNER_A = '0x00000000000000000000000000000000000000a1';
export const OWNER_B = '0x00000000000000000000000000000000000000b2';
export const EOA = '0x00000000000000000000000000000000000000c3';
export const TARGET = '0x00000000000000000000000000000000000000d4';
export const OTHER_TARGET = '0x00000000000000000000000000000000000000d5';
export const HASH = `0x${'11'.repeat(32)}`;
export const OTHER_HASH = `0x${'22'.repeat(32)}`;

export function signature(over: Partial<SignatureRow> = {}): SignatureRow {
	return { safeTxHash: HASH, signer: OWNER_A, kind: 'ecdsa', owner: true, accepted: true, ...over };
}

export function batch(over: Partial<SafeBatchStage> = {}): SafeBatchStage {
	return {
		kind: 'batch',
		safe: SAFE,
		nonce: '7',
		calls: [
			{
				step: 'invoke.setValue',
				to: TARGET,
				contract: 'fixture',
				value: '5',
				data: '0xdeadbeef',
				func: 'setValue',
				args: ['42'],
			},
		],
		tx: {
			to: TARGET,
			value: '5',
			data: '0xdeadbeef',
			operation: 0,
			safeTxGas: '0',
			baseGas: '0',
			gasPrice: '0',
			gasToken: '0x0000000000000000000000000000000000000000',
			refundReceiver: '0x0000000000000000000000000000000000000000',
			nonce: '7',
		},
		domainHash: `0x${'aa'.repeat(32)}`,
		messageHash: `0x${'bb'.repeat(32)}`,
		safeTxHash: HASH,
		signatures: [signature(), signature({ signer: OWNER_B })],
		approvedOnChain: [],
		confirmations: 2,
		threshold: 2,
		propose: `cast safe propose ${SAFE} ${TARGET} --data 0xdeadbeef --value 5 --operation call --nonce 7 --rpc-url "$RPC_URL"`,
		...over,
	};
}

export function signerStage(over: Partial<SignerStage> = {}): SignerStage {
	return {
		kind: 'signer',
		signer: EOA,
		calls: [{ step: 'invoke.fromEoa', to: TARGET, value: '0', data: '0xcafe' }],
		...over,
	};
}

export const TIMELOCK = '0x00000000000000000000000000000000000000e5';
export const OP_ID = `0x${'33'.repeat(32)}`;
export const OP_SALT = `0x${'44'.repeat(32)}`;

export function timelockStage(over: Partial<TimelockStage> = {}): TimelockStage {
	return {
		kind: 'timelock',
		timelock: TIMELOCK,
		minDelay: '3600',
		id: OP_ID,
		salt: OP_SALT,
		predecessor: `0x${'00'.repeat(32)}`,
		calls: [{ step: 'invoke.setValue', to: TARGET, value: '0', data: '0xdeadbeef' }],
		state: 'unscheduled',
		readyAt: '1003600',
		schedule: batch({ nonce: '7', safeTxHash: HASH }),
		execute: batch({ nonce: '8', safeTxHash: OTHER_HASH }),
		...over,
	};
}

export function safeReport(over: Partial<SafeReport> = {}): SafeReport {
	return {
		safes: [
			{
				address: SAFE,
				version: '1.4.1',
				threshold: 2,
				owners: [OWNER_A, OWNER_B, EOA],
				nonce: '7',
				multiSend: null,
			},
		],
		stages: [batch()],
		unknownSignatures: [],
		errors: [],
		partialRecord: false,
		...over,
	};
}
