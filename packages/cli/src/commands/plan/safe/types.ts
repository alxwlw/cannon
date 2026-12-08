import type * as viem from 'viem';

export type SafeVersion = '1.3.0' | '1.4.1';

/** One log of a send: the emitter and its first topic (null for an anonymous event without topics). */
export interface CallLog {
	address: viem.Address;
	topic0: viem.Hex | null;
}

/** Where a timelock operation stands at the pinned block. */
export type TimelockState = 'unscheduled' | 'pending' | 'ready' | 'done';

/**
 * One transaction the fork build sent, in send order. `step` is `runtime.currentStep` (the root step). `hash` and
 * `logs` are set on every send captured from the fork; a synthetic call (never executed on the fork) has neither.
 */
export interface CapturedTx {
	step: string;
	from: viem.Address;
	to: viem.Address | null;
	value: bigint;
	data: viem.Hex;
	hash?: viem.Hex;
	logs?: CallLog[];
}

export interface SafeTx {
	to: viem.Address;
	value: bigint;
	data: viem.Hex;
	operation: 0 | 1;
	safeTxGas: bigint;
	baseGas: bigint;
	gasPrice: bigint;
	gasToken: viem.Address;
	refundReceiver: viem.Address;
	nonce: bigint;
}

export type Stage =
	| { kind: 'safe'; safe: viem.Address; calls: CapturedTx[] }
	| { kind: 'timelock'; timelock: viem.Address; calls: CapturedTx[] }
	| { kind: 'signer'; signer: viem.Address; calls: CapturedTx[] };

export interface SafeHashes {
	domainHash: viem.Hex;
	messageHash: viem.Hex;
	safeTxHash: viem.Hex;
}

// report shapes: JSON-safe (bigint -> decimal string), addresses checksummed
export interface SafeCallRow {
	step: string;
	to: string | null;
	value: string;
	data: string;
	/** the key of the contract in the build state (nested imports included), when the target is in it */
	contract?: string;
	func?: string;
	args?: unknown[];
	/** the (address, topic0) of the logs the send emitted on the fork, in receipt order; absent for a synthetic call */
	logs?: { address: string; topic0: string | null }[];
}

export type SignatureKind = 'ecdsa' | 'eth_sign' | 'approved' | 'contract';

export interface SignatureRow {
	safeTxHash: string;
	signer: string | null;
	kind: SignatureKind;
	owner: boolean;
	accepted: boolean;
	error?: string;
}

export interface SafeBatchStage {
	kind: 'batch';
	safe: string;
	nonce: string;
	calls: SafeCallRow[];
	tx: {
		to: string;
		value: string;
		data: string;
		operation: 0 | 1;
		safeTxGas: string;
		baseGas: string;
		gasPrice: string;
		gasToken: string;
		refundReceiver: string;
		nonce: string;
	};
	domainHash: string;
	messageHash: string;
	safeTxHash: string;
	signatures: SignatureRow[];
	approvedOnChain: string[];
	confirmations: number;
	threshold: number;
	propose: string;
}

export interface SignerStage {
	kind: 'signer';
	signer: string;
	calls: SafeCallRow[];
}

/** The `cast send` of `executeBatch` for an open EXECUTOR_ROLE: anyone may send it, no Safe batch is needed. */
export interface TimelockSend {
	kind: 'send';
	command: string;
}

/** A run of timelock transactions as one operation: scheduled by a Safe batch (when unscheduled), then executed. */
export interface TimelockStage {
	kind: 'timelock';
	timelock: string;
	/** seconds */
	minDelay: string;
	id: string;
	salt: string;
	predecessor: string;
	/** the calls of the operation in the order of `targets`, with their steps and logs */
	calls: SafeCallRow[];
	/** the state of the operation at the pinned block */
	state: TimelockState;
	/** unix seconds; null when the operation is done */
	readyAt: string | null;
	schedule: SafeBatchStage | null;
	execute: SafeBatchStage | TimelockSend | null;
}

export interface SafeReport {
	/**
	 * `multiSend` is null when no batch of this Safe resolved a MultiSendCallOnly: either none had more than one call, or
	 * `multiSendUnresolved` is true (a batch needed one and its resolution failed, see `errors`).
	 */
	safes: {
		address: string;
		version: SafeVersion;
		threshold: number;
		owners: string[];
		nonce: string;
		multiSend: string | null;
		multiSendUnresolved?: true;
	}[];
	stages: (SafeBatchStage | SignerStage | TimelockStage)[];
	unknownSignatures: SignatureRow[];
	errors: { step?: string; detail: string }[];
	/** the record was written by a partial build: a batch of these steps may already have been executed */
	partialRecord: boolean;
}
