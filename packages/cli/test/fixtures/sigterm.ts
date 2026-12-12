// Child process for console.test.ts: loads the code whose SIGTERM listener is under test and
// reports through stdout lines. Mode is argv[2]: idle | anvil | build.
const mode = process.argv[2];

async function main() {
	if (mode === 'idle') {
		await import('../../src/util/console');
		setInterval(() => undefined, 1000);
		console.log('ready');
	} else if (mode === 'anvil') {
		const { runRpc } = await import('../../src/rpc');
		const node = await runRpc({ port: 0 });
		setInterval(() => undefined, 1000);
		console.log(`ready ${node.pid}`);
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
			console.log('cancelled');
			setTimeout(() => {
				detach();
				detach();
				console.log('detached');
			}, 200);
		});
		setInterval(() => undefined, 1000);
		console.log('ready');
	} else {
		throw new Error(`unknown mode ${mode}`);
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
