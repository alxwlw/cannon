import fs from 'node:fs/promises';
import path from 'node:path';
import type * as viem from 'viem';
import { checkSafeFlags, plan } from './index';
import { exitCodeOf } from './rows';
import { toJson, toMarkdown } from './report';
import { liveSources } from './sources';
import { divertStdout } from './stdout';

export interface PlanCommandOptions {
	packageRef: string;
	chainId?: number;
	rpcUrl: string;
	cannonfile?: string;
	hints?: string;
	block?: bigint;
	depth?: number;
	bytecode: boolean;
	out?: string;
	json: boolean;
	anchors?: string;
	safe?: viem.Address;
	safeNonce?: bigint;
	safeSignatures?: string;
	safeMultisend?: viem.Address;
	timelock?: viem.Address;
	timelockSalt?: viem.Hex;
}

/**
 * The `cannon plan` command: runs `plan()`, writes the `--out` files, prints the report and returns the exit code
 * for the caller to set.
 */
export async function runPlanCommand(o: PlanCommandOptions): Promise<0 | 1 | 2> {
	// with --json, stdout carries the report alone: whatever prints on the way (the registry's offline warning, for one)
	// goes to stderr until the report is ready, also when the run fails
	const { out, json, rpcUrl, block, ...planOptions } = o;
	// no chain needed: a usage error shows before the RPC is asked anything
	checkSafeFlags(planOptions);
	const restore = json ? divertStdout() : () => undefined;
	let report;
	try {
		report = await plan(planOptions, await liveSources({ rpcUrl, block }));
	} finally {
		restore();
	}

	if (out) {
		await fs.mkdir(out, { recursive: true });
		await fs.writeFile(path.join(out, 'plan.json'), toJson(report));
		await fs.writeFile(path.join(out, 'plan.md'), toMarkdown(report));
	}
	process.stdout.write(json ? toJson(report) : toMarkdown(report));

	return exitCodeOf(report);
}
