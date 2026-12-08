import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectUrlSecrets } from './secrets';

let dirs: string[] = [];

function settingsDir(content: string | undefined) {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'mcp-secrets-'));
	dirs.push(dir);
	if (content !== undefined) writeFileSync(path.join(dir, 'settings.json'), content);
	return dir;
}

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
});

test('collects the URL variables the CLI resolves', () => {
	const env = {
		CANNON_PROVIDER_URL: 'http://prov.example/v3/P1',
		CANNON_RPC_URL: 'http://rpc.example/v3/P2',
		CANNON_REGISTRY_RPC_URL: 'http://reg.example/v3/P3',
		CANNON_IPFS_URL: 'https://ipfs.example/P4',
		CANNON_WRITE_IPFS_URL: 'https://write.example/P5',
		CANNON_PUBLISH_IPFS_URL: 'https://publish.example/P6',
		CANNON_DIRECTORY: settingsDir(undefined),
	};
	expect(collectUrlSecrets(env)).toEqual([
		'http://prov.example/v3/P1',
		'http://rpc.example/v3/P2',
		'http://reg.example/v3/P3',
		'https://ipfs.example/P4',
		'https://write.example/P5',
		'https://publish.example/P6',
	]);
});

test('splits comma lists, drops empty items and tokens that are not URLs', () => {
	const env = {
		CANNON_PROVIDER_URL: 'frame,direct',
		CANNON_RPC_URL: ' http://a.example/K1 ,,wss://b.example/K2,',
		CANNON_IPFS_URL: 'not a url',
		CANNON_DIRECTORY: settingsDir(undefined),
	};
	expect(collectUrlSecrets(env)).toEqual(['http://a.example/K1', 'wss://b.example/K2']);
});

test('reads the settings file of CANNON_DIRECTORY', () => {
	const file = JSON.stringify({
		providerUrl: 'http://file-prov.example/v3/F1',
		rpcUrl: 'frame',
		ipfsUrl: 'https://file-ipfs.example/F2',
		writeIpfsUrl: 'https://file-write.example/F3',
		publishIpfsUrl: 'https://file-publish.example/F4',
		registries: [
			{ rpcUrl: ['http://r1.example/F5', 'http://r2.example/F6'] },
			{ rpcUrl: 'http://r3.example/F7' },
			{ name: 'no rpc' },
			null,
		],
		privateKey: '0xabc',
	});
	expect(collectUrlSecrets({ CANNON_DIRECTORY: settingsDir(file) })).toEqual([
		'http://file-prov.example/v3/F1',
		'https://file-ipfs.example/F2',
		'https://file-write.example/F3',
		'https://file-publish.example/F4',
		'http://r1.example/F5',
		'http://r2.example/F6',
		'http://r3.example/F7',
	]);
});

test('CANNON_SETTINGS replaces the file, as in the CLI', () => {
	const env = {
		CANNON_SETTINGS: JSON.stringify({ providerUrl: 'http://inline.example/S1' }),
		CANNON_DIRECTORY: settingsDir(JSON.stringify({ providerUrl: 'http://file.example/S2' })),
	};
	expect(collectUrlSecrets(env)).toEqual(['http://inline.example/S1']);
});

test('a missing or a broken settings file adds nothing and does not throw', () => {
	const env = { CANNON_RPC_URL: 'http://rpc.example/K9' };
	const only = ['http://rpc.example/K9'];
	expect(collectUrlSecrets({ ...env, CANNON_DIRECTORY: settingsDir(undefined) })).toEqual(only);
	expect(collectUrlSecrets({ ...env, CANNON_DIRECTORY: settingsDir('{not json') })).toEqual(only);
	expect(collectUrlSecrets({ ...env, CANNON_DIRECTORY: settingsDir('null') })).toEqual(only);
	expect(collectUrlSecrets({ ...env, CANNON_SETTINGS: '{not json' })).toEqual(only);
	expect(collectUrlSecrets({ ...env, CANNON_DIRECTORY: '/nonexistent/dir-for-mcp-test' })).toEqual(
		only,
	);
});

test('a leading ~ of CANNON_DIRECTORY is the home directory', () => {
	const home = settingsDir(undefined);
	const sub = path.join(home, 'cfg');
	mkdirSync(sub);
	writeFileSync(
		path.join(sub, 'settings.json'),
		JSON.stringify({ providerUrl: 'http://t.example/T1' }),
	);
	const spy = jest.spyOn(os, 'homedir').mockReturnValue(home);
	try {
		expect(collectUrlSecrets({ CANNON_DIRECTORY: '~/cfg' })).toEqual(['http://t.example/T1']);
	} finally {
		spy.mockRestore();
	}
});

test('the same URL from two sources is listed once', () => {
	const env = {
		CANNON_RPC_URL: 'http://same.example/D1',
		CANNON_PROVIDER_URL: 'http://same.example/D1',
		CANNON_DIRECTORY: settingsDir(undefined),
	};
	expect(collectUrlSecrets(env)).toEqual(['http://same.example/D1']);
});
