import { reapMarkedAnvils, RUN_MARKER_ENV } from './reap-anvil';

export default async function globalTeardown(): Promise<void> {
	const killed = await reapMarkedAnvils(process.env[RUN_MARKER_ENV]);
	if (killed.length > 0) {
		process.stderr.write(
			`jest: killed ${killed.length} anvil left by the run: ${killed.join(', ')}\n`,
		);
	}
}
