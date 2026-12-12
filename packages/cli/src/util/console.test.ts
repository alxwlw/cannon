import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

const FIXTURE = path.resolve(__dirname, '../../test/fixtures/signals.ts');
const LINE_TIMEOUT = 30_000;
const EXIT_TIMEOUT = 10_000;

type Fixture = {
	child: ChildProcess;
	line: (re: RegExp) => Promise<RegExpMatchArray>;
	exit: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

const alive: ChildProcess[] = [];
const strayPids: number[] = [];

// stdin is a pipe the test holds open: the fixture exits when it ends, so a dead runner leaves no child behind.
function launch(args: string[]): Fixture {
	const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] });
	alive.push(child);

	const lines: string[] = [];
	const waiters: (() => void)[] = [];
	let buffered = '';
	child.stdout!.setEncoding('utf8');
	child.stdout!.on('data', (chunk: string) => {
		buffered += chunk;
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

function start(mode: 'idle' | 'anvil' | 'build' | 'build-held'): Fixture {
	return launch(['-r', 'ts-node/register/transpile-only', FIXTURE, mode]);
}

// A runner of the fixture that is killed without a chance to clean up: it spawns the fixture as start() does.
const MIDDLE = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', process.argv[1], 'idle'], {
	stdio: ['pipe', 'inherit', 'inherit'],
});
console.log('child ' + child.pid);
setInterval(() => undefined, 1000);
`;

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

describe('signal handling of the CLI', () => {
	jest.setTimeout(60_000);

	afterEach(() => {
		for (const child of alive.splice(0)) {
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
		}
		for (const pid of strayPids.splice(0)) {
			try {
				process.kill(pid, 'SIGKILL');
			} catch {
				// already gone
			}
		}
	});

	it('a fixture whose runner is killed exits on its own', async () => {
		const middle = launch(['-e', MIDDLE, FIXTURE]);
		const fixturePid = Number((await middle.line(/^child (\d+)$/))[1]);
		strayPids.push(fixturePid);
		await middle.line(/^ready$/);
		process.kill(fixturePid, 0);
		middle.child.kill('SIGKILL');
		expect(await goneWithin(fixturePid, 5000)).toBe(true);
	});

	describe.each([
		['SIGINT', 130],
		['SIGTERM', 143],
	] as const)('%s', (sig, code) => {
		it(`exits with ${code} on ${sig}`, async () => {
			const f = start('idle');
			await f.line(/^ready$/);
			f.child.kill(sig);
			expect(await f.exit()).toEqual({ code, signal: null });
		});

		it(`kills the anvil of runRpc on ${sig}`, async () => {
			const f = start('anvil');
			const anvilPid = Number((await f.line(/^ready (\d+)$/))[1]);
			strayPids.push(anvilPid);
			f.child.kill(sig);
			expect(await f.exit()).toEqual({ code, signal: null });
			expect(await goneWithin(anvilPid, 5000)).toBe(true);
		});

		it(`a live build cancels on the first ${sig} and exits with ${code} once it detaches`, async () => {
			const f = start('build');
			await f.line(/^ready$/);
			f.child.kill(sig);
			await f.line(/^cancelled$/);
			await f.line(/^detached$/);
			await new Promise((r) => setTimeout(r, 500));
			expect(f.child.exitCode).toBeNull();
			expect(f.child.signalCode).toBeNull();
			f.child.kill(sig);
			expect(await f.exit()).toEqual({ code, signal: null });
		});

		it(`a live build that never detaches exits with 1234 on the fifth ${sig}`, async () => {
			const f = start('build-held');
			await f.line(/^ready$/);
			for (let i = 0; i < 4; i++) {
				f.child.kill(sig);
				await f.line(/^signal$/);
			}
			expect(f.child.exitCode).toBeNull();
			expect(f.child.signalCode).toBeNull();
			f.child.kill(sig);
			expect(await f.exit()).toEqual({ code: 1234 & 0xff, signal: null });
		});
	});
});
