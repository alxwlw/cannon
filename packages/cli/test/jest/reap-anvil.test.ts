import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { reapMarkedAnvils, RUN_MARKER_ENV } from './reap-anvil';

const linuxIt = process.platform === 'linux' ? it : it.skip;

const marker = (suffix: string) => `reap-${process.pid}-${Date.now()}-${suffix}`;

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function exited(
	child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
	return new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			return resolve({ code: child.exitCode, signal: child.signalCode });
		}
		child.once('exit', (code, signal) => resolve({ code, signal }));
	});
}

function startAnvil(runMarker: string): Promise<ChildProcess> {
	return new Promise((resolve, reject) => {
		const child = spawn('anvil', ['--port', '0'], {
			env: { ...process.env, [RUN_MARKER_ENV]: runMarker },
		});
		child.once('error', reject);
		child.stderr.resume();
		child.stdout.on('data', (chunk: Buffer) => {
			if (chunk.toString('utf8').includes('Listening on')) resolve(child);
		});
		child.once('exit', () => reject(new Error('anvil exited before it listened')));
	});
}

async function killAll(...children: ChildProcess[]) {
	for (const c of children) {
		c.stdout?.destroy();
		c.stderr?.destroy();
		if (c.exitCode === null && c.signalCode === null) {
			c.kill('SIGKILL');
			await exited(c);
		}
	}
}

describe('reapMarkedAnvils', () => {
	linuxIt('does nothing without a marker', async () => {
		const child = await startAnvil(marker('a'));
		try {
			expect(await reapMarkedAnvils(undefined)).toEqual([]);
			expect(await reapMarkedAnvils('')).toEqual([]);
			expect(isAlive(child.pid!)).toBe(true);
		} finally {
			await killAll(child);
		}
	});

	linuxIt('kills only the anvil of its own marker', async () => {
		const markerA = marker('a');
		const markerB = marker('b');
		const a = await startAnvil(markerA);
		const b = await startAnvil(markerB);
		try {
			const gone = exited(a);
			expect(await reapMarkedAnvils(markerA)).toEqual([a.pid]);
			const { code, signal } = await gone;
			// anvil handles SIGTERM itself and exits 0
			expect(code === 0 || signal === 'SIGTERM').toBe(true);
			expect(isAlive(b.pid!)).toBe(true);
		} finally {
			await killAll(a, b);
		}
	});

	linuxIt('escalates to SIGKILL for an anvil that ignores SIGTERM', async () => {
		const dir = await mkdtemp(path.join(tmpdir(), 'reap-anvil-'));
		const runMarker = marker('c');
		let child: ChildProcess | undefined;
		try {
			await symlink('/bin/sh', path.join(dir, 'anvil'));
			child = spawn(
				path.join(dir, 'anvil'),
				['-c', "trap '' TERM; echo ready; while :; do sleep 1; done"],
				{ env: { ...process.env, [RUN_MARKER_ENV]: runMarker } },
			);
			const started = child;
			await new Promise<void>((resolve, reject) => {
				started.once('error', reject);
				started.stdout!.once('data', () => resolve());
			});
			const gone = exited(started);
			expect(await reapMarkedAnvils(runMarker, { graceMs: 200 })).toEqual([started.pid]);
			expect((await gone).signal).toBe('SIGKILL');
		} finally {
			if (child) await killAll(child);
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('returns nothing where there is no /proc', async () => {
		const missing = path.join(tmpdir(), `no-proc-${process.pid}-${Date.now()}`);
		expect(await reapMarkedAnvils('x', { procRoot: missing })).toEqual([]);
	});
});
