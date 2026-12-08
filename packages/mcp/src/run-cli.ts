import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

export interface RunResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	overflow: boolean;
}

export type Runner = (args: string[], opts?: { signal?: AbortSignal }) => Promise<RunResult>;

/** A runner that can also kill whatever it is running right now (safe in a process exit handler). */
export type CliRunner = Runner & { stopAll(): void };

export interface RunnerConfig {
	entry: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	maxOutputBytes: number;
	killGraceMs: number;
}

export const DEFAULT_TIMEOUT_MS = 600_000;
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const KILL_GRACE_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;
// The node flags of the shebang of packages/cli/bin/cannon.js.
const NODE_FLAGS = ['--enable-source-maps', '--max-old-space-size=8192'];

/** A copy of `env` without any private-key variable, with colors off. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (!/PRIVATE_KEY/i.test(key)) out[key] = value;
	}
	out.NO_COLOR = '1';
	out.FORCE_COLOR = '0';
	return out;
}

export function resolveCliEntry(env: NodeJS.ProcessEnv, cwd: string): string {
	const override = env.CANNON_MCP_CLI;
	if (override) return path.resolve(cwd, override);
	return require.resolve('@usecannon/cli/bin/cannon.js');
}

export function configFromEnv(env: NodeJS.ProcessEnv, cwd: string): RunnerConfig {
	const raw = env.CANNON_MCP_TIMEOUT_MS;
	const parsed = raw !== undefined && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
	return {
		entry: resolveCliEntry(env, cwd),
		cwd,
		env: childEnv(env),
		timeoutMs:
			Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_TIMER_MS
				? parsed
				: DEFAULT_TIMEOUT_MS,
		maxOutputBytes: MAX_OUTPUT_BYTES,
		killGraceMs: KILL_GRACE_MS,
	};
}

type StopReason = 'timedOut' | 'aborted' | 'overflow';

function killGroupOf(pid: number, sig: NodeJS.Signals) {
	try {
		process.kill(-pid, sig);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
	}
}

function runOnce(
	config: RunnerConfig,
	args: string[],
	signal: AbortSignal | undefined,
	active: { pid?: number },
): Promise<RunResult> {
	return new Promise<RunResult>((resolve) => {
		const out: Record<'stdout' | 'stderr', Buffer[]> = { stdout: [], stderr: [] };
		const size = { stdout: 0, stderr: 0 };
		const reasons = { timedOut: false, aborted: false, overflow: false };
		let stopped = false;
		let spawnError = '';
		let killTimer: NodeJS.Timeout | undefined;
		let done = false;

		let child: ChildProcess;
		try {
			child = spawn(process.execPath, [...NODE_FLAGS, config.entry, ...args], {
				cwd: config.cwd,
				env: config.env,
				stdio: ['ignore', 'pipe', 'pipe'],
				detached: true,
			});
		} catch (e) {
			// A bad argument (NUL byte, E2BIG) throws here; the runner never rejects.
			const err = e as NodeJS.ErrnoException;
			resolve({
				exitCode: null,
				signal: null,
				stdout: '',
				stderr: `${err.code ?? err.name}: ${err.message}`,
				...reasons,
			});
			return;
		}
		active.pid = child.pid;

		const killGroup = (sig: NodeJS.Signals) => {
			if (child.pid !== undefined) killGroupOf(child.pid, sig);
		};

		const stop = (reason: StopReason) => {
			if (done || stopped) return;
			reasons[reason] = true;
			stopped = true;
			killGroup('SIGTERM');
			killTimer = setTimeout(() => killGroup('SIGKILL'), config.killGraceMs);
		};

		const finish = (exitCode: number | null, sig: NodeJS.Signals | null) => {
			if (done) return;
			done = true;
			active.pid = undefined;
			clearTimeout(timeoutTimer);
			clearTimeout(killTimer);
			// Anything of the group that outlived the leader goes with it.
			if (stopped) killGroup('SIGKILL');
			signal?.removeEventListener('abort', onAbort);
			const text = (k: 'stdout' | 'stderr') => Buffer.concat(out[k]).toString('utf8');
			resolve({
				exitCode,
				signal: sig,
				stdout: text('stdout'),
				stderr: spawnError ? `${text('stderr')}${spawnError}` : text('stderr'),
				...reasons,
			});
		};

		const onAbort = () => stop('aborted');

		// Listeners go on before anything can be awaited.
		child.on('error', (err) => {
			spawnError = String(err.message);
			if (child.pid === undefined) finish(null, null);
		});
		child.on('close', (code, sig) => finish(code, sig));

		for (const key of ['stdout', 'stderr'] as const) {
			child[key]?.on('data', (chunk: Buffer) => {
				const room = config.maxOutputBytes - size[key];
				if (chunk.length > room) {
					if (room > 0) out[key].push(chunk.subarray(0, room));
					size[key] = config.maxOutputBytes;
					stop('overflow');
					return;
				}
				out[key].push(chunk);
				size[key] += chunk.length;
			});
		}

		const timeoutTimer = setTimeout(() => stop('timedOut'), config.timeoutMs);
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener('abort', onAbort, { once: true });
		}
	});
}

export function createRunner(config: RunnerConfig): CliRunner {
	let tail: Promise<unknown> = Promise.resolve();
	const active: { pid?: number } = {};
	const run: Runner = (args, opts) => {
		const result = tail.then(() => runOnce(config, args, opts?.signal, active));
		tail = result.catch(() => undefined);
		return result;
	};
	return Object.assign(run, {
		stopAll() {
			if (active.pid !== undefined) killGroupOf(active.pid, 'SIGKILL');
		},
	});
}
