import { debugVerbosity } from './debug';
import { Command } from './types';

export const planCommand: Command = {
	description:
		'Check a deployed package, or a cannonfile without a record, against the live chain and show what a build would change (read-only). Exit code: 0 in sync, 2 drift or pending changes, 1 the run failed',
	arguments: [
		{
			flags: '<packageRef>',
			description:
				'Name, version and preset of the deployed Cannon package (name:version@preset) or its ipfs:// url, or the path of a cannonfile (*.toml) to check without a record: it is built on a local fork of the chain',
		},
	],
	options: [
		{
			flags: '-c --chain-id <chainId>',
			description: 'Chain ID of the variant to check',
		},
		{
			flags: '-n --rpc-url <url>',
			description: 'RPC endpoint of the chain to check against (required)',
		},
		{
			flags: '--cannonfile <path>',
			description:
				'Cannonfile to compare with the deployed record: lists the steps a build would add, change or remove',
		},
		{
			flags: '--anchors <file>',
			description:
				'A cannonfile run only: JSON file of live addresses by context path (`{"contracts.<Name>": "0x…"}`, `imports.<clone>.contracts.<Name>`) for contracts not deployed with create2 and for the contracts of cloned packages',
		},
		{
			flags: '--hints <file>',
			description:
				'JavaScript module (CommonJS, or ESM as .mjs) exporting `checks` (by setter name), `skip` (step names or RegExps) and `enumerations` (functions adding rows), for steps the automatic rules cannot judge',
		},
		{
			flags: '--safe <address>',
			description:
				'Safe that signs the steps without a `from` (needs --cannonfile with a package record): builds the cannonfile over the record on a local fork and prints the Safe transaction of every batch (calls, nonce, safeTxHash, a `cast safe propose` line) and the checks of the collected signatures. Nothing is signed or sent',
		},
		{
			flags: '--safe-nonce <n>',
			description:
				'Needs --safe: the nonce of the first batch of that Safe (default: the nonce() of the Safe at the checked block; not below it)',
		},
		{
			flags: '--safe-signatures <file>',
			description:
				'Needs --safe: JSON file of collected signatures by safeTxHash (`{"0x<safeTxHash>": ["0x<65 bytes>", …]}` or one concatenated hex string) to check against the Safe. A signature the Safe refuses, or one under a hash no batch has, makes the exit code 2',
		},
		{
			flags: '--safe-multisend <address>',
			description:
				'Needs --safe: MultiSendCallOnly to batch through, instead of the canonical one of the Safe version (it must have code at the checked block)',
		},
		{
			flags: '--timelock <address>',
			description:
				'Needs --safe: TimelockController that signs the steps without a `from` instead of the Safe. The Safe proposes scheduleBatch of each operation; executeBatch after the delay is proposed by a Safe that holds EXECUTOR_ROLE, or is a `cast send` line when that role is open; the plan shows the operation with its id, salt and state at the checked block',
		},
		{
			flags: '--timelock-salt <salt>',
			description:
				'Needs --safe: the salt (0x + 64 hex digits) of the timelock operation, instead of the one derived from its step names and their recorded transactions',
		},
		{
			flags: '--block <number>',
			description:
				'Block to read every check at, not above the head (default: the latest block, fixed once at start)',
		},
		{
			flags: '--depth <number>',
			description:
				'How many levels of cloned packages to walk into (default: all); a clone past it is not checked',
		},
		{
			flags: '--no-bytecode',
			description: 'Skip the deployed bytecode checks',
		},
		{
			flags: '-o --out <dir>',
			description: 'Also write plan.json and plan.md into this directory',
		},
		{
			flags: '--json',
			description: 'Print the report as JSON instead of Markdown',
		},
		...debugVerbosity,
	],
};
