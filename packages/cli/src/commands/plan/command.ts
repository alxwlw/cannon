import fs from 'node:fs/promises';
import path from 'node:path';
import { plan } from './index';
import { exitCodeOf } from './rows';
import { toJson, toMarkdown } from './report';
import { liveSources } from './sources';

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
}

/**
 * The `cannon plan` command: runs `plan()`, writes the `--out` files, prints the report and returns the exit code
 * for the caller to set.
 */
export async function runPlanCommand(o: PlanCommandOptions): Promise<0 | 1 | 2> {
  // with --json, stdout carries the report alone: whatever prints on the way (the registry's offline warning, for one)
  // goes to stderr until the report is ready, also when the run fails
  const { out, json, rpcUrl, block, ...planOptions } = o;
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

/** Sends what is written to stdout to stderr; the returned function puts stdout back. */
function divertStdout(): () => void {
  const write = process.stdout.write;
  process.stdout.write = ((...args: unknown[]) =>
    (process.stderr.write as (...a: unknown[]) => boolean).apply(process.stderr, args)) as typeof write;
  return () => {
    process.stdout.write = write;
  };
}
