import { readFileSync } from 'node:fs';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { configFromEnv, createRunner } from './run-cli';
import { createServer } from './server';

export async function main(): Promise<void> {
	const config = configFromEnv(process.env, process.cwd());
	const runner = createRunner(config);
	const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as {
		version: string;
	};
	const server = createServer({
		runner,
		env: process.env,
		version: pkg.version,
		timeoutMs: config.timeoutMs,
		maxOutputBytes: config.maxOutputBytes,
	});

	// Children run in their own process group: kill the current one on every way out.
	const stop = () => {
		try {
			runner.stopAll();
		} catch (err) {
			process.stderr.write(`cannon-mcp: stopAll failed: ${String(err)}\n`);
		}
	};
	const quit = () => {
		stop();
		process.exit(0);
	};
	process.on('exit', stop);
	process.on('SIGINT', quit);
	process.on('SIGTERM', quit);
	server.server.onclose = quit;

	await server.connect(new StdioServerTransport());
}
