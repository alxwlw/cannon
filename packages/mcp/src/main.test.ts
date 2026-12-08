import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readVersion, wireShutdown, type ProcLike } from './main';

type Listener = () => void;

function setup(stopAll: () => void = () => undefined) {
	const handlers = new Map<string, Listener>();
	const stdin = new Map<string, Listener>();
	const stderr: string[] = [];
	const exit = jest.fn();
	const proc: ProcLike = {
		stdin: { on: (e, l) => void stdin.set(e, l) },
		stderr: { write: (t) => void stderr.push(t) },
		on: (e, l) => void handlers.set(e, l),
		exit,
	};
	const stop = jest.fn(stopAll);
	const server: { server: { onclose?: () => void } } = { server: {} };
	wireShutdown({ stopAll: stop }, server, proc);
	const triggers: Record<string, Listener> = {
		'stdin end': () => stdin.get('end')?.(),
		'stdin close': () => stdin.get('close')?.(),
		'server onclose': () => server.server.onclose?.(),
		SIGINT: () => handlers.get('SIGINT')?.(),
		SIGTERM: () => handlers.get('SIGTERM')?.(),
		SIGHUP: () => handlers.get('SIGHUP')?.(),
		exit: () => handlers.get('exit')?.(),
	};
	return { stop, exit, stderr, triggers };
}

test.each(['stdin end', 'stdin close', 'server onclose', 'SIGINT', 'SIGTERM', 'SIGHUP'])(
	'%s stops the child and exits 0',
	(name) => {
		const { stop, exit, triggers } = setup();
		triggers[name]();
		expect(stop).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(0);
	},
);

test("'exit' stops the child and does not call exit again", () => {
	const { stop, exit, triggers } = setup();
	triggers.exit();
	expect(stop).toHaveBeenCalledTimes(1);
	expect(exit).not.toHaveBeenCalled();
});

test.each(['stdin end', 'stdin close', 'server onclose', 'SIGINT', 'SIGTERM', 'SIGHUP', 'exit'])(
	'a stopAll that throws EPERM is reported on stderr and %s still finishes',
	(name) => {
		const err = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
		const { exit, stderr, triggers } = setup(() => {
			throw err;
		});
		triggers[name]();
		expect(stderr).toEqual(['cannon-mcp: stopAll failed: Error: kill EPERM\n']);
		if (name === 'exit') expect(exit).not.toHaveBeenCalled();
		else expect(exit).toHaveBeenCalledWith(0);
	},
);

test('readVersion needs a string version', () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'mcp-ver-'));
	const good = path.join(dir, 'a.json');
	const bad = path.join(dir, 'b.json');
	writeFileSync(good, '{"version":"1.2.3"}');
	writeFileSync(bad, '{}');
	expect(readVersion(good)).toBe('1.2.3');
	expect(() => readVersion(bad)).toThrow('has no string "version"');
});
