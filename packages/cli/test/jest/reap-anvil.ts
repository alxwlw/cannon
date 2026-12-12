import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/** The variable `globalSetup` sets; the workers and the anvil they start inherit it. */
export const RUN_MARKER_ENV = 'CANNON_JEST_RUN';

function isGone(e: unknown): boolean {
	return (e as NodeJS.ErrnoException)?.code === 'ESRCH';
}

function signal(pid: number, sig: NodeJS.Signals | 0) {
	try {
		process.kill(pid, sig);
	} catch (e) {
		if (!isGone(e)) throw e;
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		if (isGone(e)) return false;
		throw e;
	}
}

async function carriesMarker(dir: string, marker: string): Promise<boolean> {
	try {
		const comm = (await readFile(path.join(dir, 'comm'), 'utf8')).replace(/\n$/, '');
		if (comm !== 'anvil') return false;
		const environ = await readFile(path.join(dir, 'environ'), 'utf8');
		return environ.split('\0').includes(`${RUN_MARKER_ENV}=${marker}`);
	} catch {
		// unreadable or gone between the listing and the read
		return false;
	}
}

/**
 * Kills the anvil processes whose environment holds this run's marker (Linux `/proc`): SIGTERM, and SIGKILL for
 * those still alive after `graceMs`. Returns the pids it found.
 */
export async function reapMarkedAnvils(
	marker: string | undefined,
	opts: { procRoot?: string; graceMs?: number } = {},
): Promise<number[]> {
	if (!marker) return [];
	const procRoot = opts.procRoot ?? '/proc';
	const graceMs = opts.graceMs ?? 5000;

	let entries: string[];
	try {
		entries = await readdir(procRoot);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		// no /proc on this host is the expected case; anything else must not look like "nothing leaked"
		if (code !== 'ENOENT' && code !== 'ENOTDIR') {
			process.stderr.write(`reap-anvil: cannot list ${procRoot}: ${code ?? String(e)}\n`);
		}
		return [];
	}

	const found: number[] = [];
	for (const name of entries) {
		if (!/^\d+$/.test(name)) continue;
		if (await carriesMarker(path.join(procRoot, name), marker)) found.push(Number(name));
	}

	for (const pid of found) signal(pid, 'SIGTERM');
	const deadline = Date.now() + graceMs;
	while (found.some(isAlive) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	for (const pid of found) if (isAlive(pid)) signal(pid, 'SIGKILL');
	return found;
}
