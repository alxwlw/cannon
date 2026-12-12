// Child process for console.test.ts: loads the code whose SIGINT and SIGTERM listeners are under test and
// reports through stdout lines. Mode is argv[2]: idle | anvil | build | build-held.
const mode = process.argv[2];
const out = (line: string) => process.stdout.write(line + '\n');

// The runner holds our stdin open. When it ends (the runner is gone), leave through process.exit, so the exit hooks
// run (the anvil of runRpc is killed there).
process.stdin.on('end', () => process.exit(3));
process.stdin.resume();

async function main() {
	if (mode === 'idle') {
		await import('../../src/util/console');
		setInterval(() => undefined, 1000);
		out('ready');
	} else if (mode === 'anvil') {
		const { runRpc } = await import('../../src/rpc');
		const node = await runRpc({ port: 0 });
		setInterval(() => undefined, 1000);
		out(`ready ${node.pid}`);
	} else if (mode === 'build') {
		const { cancelBuildOnSignals } = await import('../../src/commands/build');
		let cancelled = false;
		const runtime = {
			isCancelled: () => cancelled,
			cancel: () => {
				cancelled = true;
			},
		};
		const detach = cancelBuildOnSignals(runtime, () => {
			out('cancelled');
			setTimeout(() => {
				detach();
				detach();
				out('detached');
			}, 200);
		});
		setInterval(() => undefined, 1000);
		out('ready');
	} else if (mode === 'build-held') {
		// A build that never detaches: isCancelled runs once per signal. Its line is deferred to setImmediate, so it
		// appears only if the process survived the handler of that signal (a handler that exits never prints it).
		const { cancelBuildOnSignals } = await import('../../src/commands/build');
		let cancelled = false;
		const runtime = {
			isCancelled: () => {
				setImmediate(() => out('signal'));
				return cancelled;
			},
			cancel: () => {
				cancelled = true;
			},
		};
		cancelBuildOnSignals(runtime, () => out('cancelled'));
		setInterval(() => undefined, 1000);
		out('ready');
	} else {
		throw new Error(`unknown mode ${mode}`);
	}
}

main().catch((err) => {
	process.stderr.write(String(err) + '\n');
	process.exit(1);
});
