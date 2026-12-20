import { exec } from 'child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { resolveCannonVersion } from './helpers';
import { resolveCliSettings } from './settings';

jest.mock('./settings');
jest.mock('./util/is-connected-to-internet', () => ({
	isConnectedToInternet: () => Promise.resolve(true),
}));
jest.mock('child_process', () => ({
	...jest.requireActual<typeof import('child_process')>('child_process'),
	exec: jest.fn((_command: string, done: (...args: unknown[]) => void) =>
		done(null, '3.1.0\n', ''),
	),
}));

describe('resolveCannonVersion', () => {
	let cannonDirectory: string;

	beforeEach(async () => {
		cannonDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'cannon-version-'));
		jest
			.mocked(resolveCliSettings)
			.mockReturnValue({ cannonDirectory } as ReturnType<typeof resolveCliSettings>);
	});

	afterEach(() => fs.remove(cannonDirectory));

	it('asks npm for the package this repository publishes, not for the original one', async () => {
		expect(await resolveCannonVersion()).toBe('3.1.0');
		expect(jest.mocked(exec).mock.calls.map(([command]) => command)).toEqual([
			'npm view @alxwlw/cannon-cli version',
		]);
	});
});
