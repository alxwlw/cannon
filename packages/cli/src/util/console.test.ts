import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

const FIXTURE = path.resolve(__dirname, '../../test/fixtures/sigterm.ts');
const LINE_TIMEOUT = 30_000;
const EXIT_TIMEOUT = 10_000;

type Fixture = {
	child: ChildProcess;
	line: (re: RegExp) => Promise<RegExpMatchArray>;
	exit: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

const alive: ChildProcess[] = [];
const anvilPids: number[] = [];

function start(mode: 'idle' | 'anvil' | 'build'): Fixture {
	const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', FIXTURE, mode], {
		stdio: ['ignore', 'pipe', 'inherit'],
	});
	alive.push(child);

	const lines: string[] = [];
	const waiters: (() => void)[] = [];
	let buffered = '';
	child.stdout!.on('data', (buf: Buffer) => {
		buffered += buf.toString('utf8');
		const parts = buffered.split('\n');
		buffered = parts.pop()!;
		lines.push(...parts);
		waiters.splice(0).forEach((w) => w());
	});

	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
		(resolve, reject) => {
			child.on('error', reject);
			child.on('close', (code, signal) => resolve({ code, signal }));
		},
	);

	const bounded = <T>(p: Promise<T>, ms: number, what: string) =>
		new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), ms);
			p.then(
				(v) => {
					clearTimeout(timer);
					resolve(v);
				},
				(e) => {
					clearTimeout(timer);
					reject(e);
				},
			);
		});

	const line = (re: RegExp) =>
		bounded(
			(async () => {
				for (;;) {
					for (let i = 0; i < lines.length; i++) {
						const m = lines[i].match(re);
						if (m) {
							lines.splice(0, i + 1);
							return m;
						}
					}
					await new Promise<void>((r) => waiters.push(r));
				}
			})(),
			LINE_TIMEOUT,
			`line ${re}`,
		);

	return { child, line, exit: () => bounded(exited, EXIT_TIMEOUT, 'exit') };
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch (err: any) {
			return err.code === 'ESRCH';
		}
		if (Date.now() > deadline) return false;
		await new Promise((r) => setTimeout(r, 50));
	}
}

describe('SIGTERM handling of the CLI', () => {
	jest.setTimeout(60_000);

	afterEach(() => {
		for (const child of alive.splice(0)) {
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
		}
		for (const pid of anvilPids.splice(0)) {
			try {
				process.kill(pid, 'SIGKILL');
			} catch {
				// already gone
			}
		}
	});

	it('exits with 143 on SIGTERM', async () => {
		const f = start('idle');
		await f.line(/^ready$/);
		f.child.kill('SIGTERM');
		expect(await f.exit()).toEqual({ code: 143, signal: null });
	});

	it('kills the anvil of runRpc on SIGTERM', async () => {
		const f = start('anvil');
		const anvilPid = Number((await f.line(/^ready (\d+)$/))[1]);
		anvilPids.push(anvilPid);
		f.child.kill('SIGTERM');
		expect(await f.exit()).toEqual({ code: 143, signal: null });
		expect(await goneWithin(anvilPid, 5000)).toBe(true);
	});

	it('a live build cancels on the first SIGTERM and exits on the next one once it detaches', async () => {
		const f = start('build');
		await f.line(/^ready$/);
		f.child.kill('SIGTERM');
		await f.line(/^cancelled$/);
		await f.line(/^detached$/);
		await new Promise((r) => setTimeout(r, 500));
		expect(f.child.exitCode).toBeNull();
		expect(f.child.signalCode).toBeNull();
		f.child.kill('SIGTERM');
		expect(await f.exit()).toEqual({ code: 143, signal: null });
	});
});
