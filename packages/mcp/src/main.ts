import { readFileSync } from 'node:fs';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { configFromEnv, createRunner } from './run-cli';
import { collectUrlSecrets } from './secrets';
import { createServer } from './server';

/** What `wireShutdown` needs from the process; `process` itself fits. */
export interface ProcLike {
	stdin: { on(event: 'end' | 'close', listener: () => void): unknown };
	stderr: { write(text: string): unknown };
	on(event: 'exit' | 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: () => void): unknown;
	exit(code: number): unknown;
}

export function readVersion(file: string): string {
	const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
	const version = (parsed as { version?: unknown } | null)?.version;
	if (typeof version !== 'string') throw new Error(`${file} has no string "version"`);
	return version;
}

/**
 * Children run in their own process group: kill the current one on every way out
 * (client closed the transport or stdin, a signal, process exit).
 */
export function wireShutdown(
	runner: { stopAll(): void },
	server: { server: { onclose?: () => void } },
	proc: ProcLike,
): void {
	const stop = () => {
		try {
			runner.stopAll();
		} catch (err) {
			proc.stderr.write(`cannon-mcp: stopAll failed: ${String(err)}\n`);
		}
	};
	const quit = () => {
		stop();
		proc.exit(0);
	};
	proc.on('exit', stop);
	for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) proc.on(sig, quit);
	// SDK 1.32.2: StdioServerTransport never calls onclose on stdin EOF.
	proc.stdin.on('end', quit);
	proc.stdin.on('close', quit);
	server.server.onclose = quit;
}

export async function main(): Promise<void> {
	const config = configFromEnv(process.env, process.cwd());
	const runner = createRunner(config);
	const server = createServer({
		runner,
		env: process.env,
		version: readVersion(path.join(__dirname, '..', 'package.json')),
		timeoutMs: config.timeoutMs,
		maxOutputBytes: config.maxOutputBytes,
		urlSecrets: collectUrlSecrets(process.env),
		
	});
	wireShutdown(runner, server, process);
	await server.connect(new StdioServerTransport());
}
