import { RUN_MARKER_ENV } from './reap-anvil';

export default async function globalSetup(): Promise<void> {
	process.env[RUN_MARKER_ENV] = `${process.pid}-${Date.now()}`;
}
