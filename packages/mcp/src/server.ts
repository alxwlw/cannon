import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { RunResult, Runner } from './run-cli';
import {
	buildDryRunTool,
	decodeTool,
	inspectTool,
	planTool,
	rpcUrl as rpcUrlSchema,
	traceTool,
	type ToolDef,
} from './tools';

export interface ServerOptions {
	runner: Runner;
	/** The environment of the server (where CANNON_RPC_URL is read), not the child's. */
	env: NodeJS.ProcessEnv;
	version: string;
	timeoutMs: number;
	maxOutputBytes: number;
	/** URLs the CLI resolves by itself (`collectUrlSecrets`), masked in every answer. */
	urlSecrets?: string[];
}

const MASK = '<rpc-url>';
const MIN_FRAGMENT = 8;
const STDERR_TAIL = 8000;
const STDOUT_TAIL = 4000;
// eslint-disable-next-line no-control-regex -- ANSI escape sequences start with ESC
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** Replaces every secret, and a secret cut off at the end of the text, with `<rpc-url>`. */
export function mask(text: string, secrets: string[]): string {
	const list = secrets.filter((s) => s !== '').sort((a, b) => b.length - a.length);
	let out = text;
	for (const secret of list) out = out.split(secret).join(MASK);
	let cut = 0;
	for (const secret of list) {
		const max = Math.min(secret.length - 1, out.length);
		for (let k = max; k >= Math.max(MIN_FRAGMENT, cut + 1); k--) {
			if (out.endsWith(secret.slice(0, k))) {
				cut = k;
				break;
			}
		}
	}
	return cut > 0 ? out.slice(0, out.length - cut) + MASK : out;
}

/** The last `n` UTF-16 units, without a leading lone low surrogate. */
const tailOf = (text: string, n: number) => {
	const t = text.slice(-n);
	return /^[\uDC00-\uDFFF]/.test(t) ? t.slice(1) : t;
};

const clean = (text: string, secrets: string[]) => mask(text.replace(ANSI, ''), secrets);

function reason(command: string, r: RunResult, o: { timeoutMs: number; maxOutputBytes: number }) {
	if (r.timedOut) return `cannon ${command} timed out after ${o.timeoutMs} ms`;
	if (r.aborted) return `cannon ${command} was cancelled`;
	if (r.overflow) {
		return `cannon ${command} printed more than ${o.maxOutputBytes} bytes and was stopped`;
	}
	if (r.exitCode === null && r.signal === null) return `cannon ${command} failed to start`;
	if (r.exitCode === null) return `cannon ${command} was killed by ${r.signal}`;
	return `cannon ${command} exited with ${r.exitCode}`;
}

export function toCallToolResult(
	command: string,
	r: RunResult,
	secrets: string[],
	opts: { timeoutMs: number; maxOutputBytes: number },
): CallToolResult {
	const stopped = r.timedOut || r.aborted || r.overflow;
	const stdout = clean(r.stdout, secrets);
	if (!stopped && r.exitCode === 0) return { content: [{ type: 'text', text: stdout }] };
	if (!stopped && command === 'plan' && r.exitCode === 2) {
		return {
			content: [
				{ type: 'text', text: 'cannon plan exited with 2: drift or pending changes' },
				{ type: 'text', text: stdout },
			],
		};
	}
	const stderr = clean(r.stderr, secrets);
	let text = reason(command, r, opts);
	if (stderr !== '') text += `\n\nstderr (tail):\n${tailOf(stderr, STDERR_TAIL)}`;
	if (stdout !== '') text += `\n\nstdout (tail):\n${tailOf(stdout, STDOUT_TAIL)}`;
	return { isError: true, content: [{ type: 'text', text }] };
}

const failure = (text: string): CallToolResult => ({
	isError: true,
	content: [{ type: 'text', text }],
});

async function execute<S extends z.ZodObject>(
	opts: ServerOptions,
	tool: ToolDef<S>,
	input: z.infer<S>,
	signal: AbortSignal,
): Promise<CallToolResult> {
	const own = (input as { rpcUrl?: string }).rpcUrl;
	const fromEnv = opts.env.CANNON_RPC_URL;
	let rpc = own;
	if (rpc === undefined && fromEnv !== undefined && fromEnv !== '' && tool.rpc !== 'none') {
		if (!rpcUrlSchema.safeParse(fromEnv).success) {
			return failure('CANNON_RPC_URL is not an http(s) or ws(s) url');
		}
		rpc = fromEnv;
	}
	if (rpc === undefined && tool.rpc === 'required') {
		return failure(`${tool.name} needs an RPC: pass rpcUrl or set CANNON_RPC_URL for the server`);
	}
	const secrets = [rpc, own, fromEnv, ...(opts.urlSecrets ?? [])].filter((s): s is string => !!s);
	try {
		const args = tool.toArgs(input, rpc);
		const result = await opts.runner(args, { signal });
		return toCallToolResult(args[0], result, secrets, opts);
	} catch (err) {
		return failure(clean(err instanceof Error ? err.message : String(err), secrets));
	}
}

export function createServer(opts: ServerOptions): McpServer {
	const server = new McpServer({ name: 'cannon-mcp', version: opts.version });
	server.registerTool(
		planTool.name,
		{ description: planTool.description, inputSchema: planTool.inputSchema },
		(input, extra) => execute(opts, planTool, input, extra.signal),
	);
	server.registerTool(
		inspectTool.name,
		{ description: inspectTool.description, inputSchema: inspectTool.inputSchema },
		(input, extra) => execute(opts, inspectTool, input, extra.signal),
	);
	server.registerTool(
		buildDryRunTool.name,
		{ description: buildDryRunTool.description, inputSchema: buildDryRunTool.inputSchema },
		(input, extra) => execute(opts, buildDryRunTool, input, extra.signal),
	);
	server.registerTool(
		decodeTool.name,
		{ description: decodeTool.description, inputSchema: decodeTool.inputSchema },
		(input, extra) => execute(opts, decodeTool, input, extra.signal),
	);
	server.registerTool(
		traceTool.name,
		{ description: traceTool.description, inputSchema: traceTool.inputSchema },
		(input, extra) => execute(opts, traceTool, input, extra.signal),
	);
	return server;
}
