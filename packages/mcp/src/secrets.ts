import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Mirrors packages/cli/src/settings.ts (the env names and the settings fields) and
// packages/cli/src/constants.ts (the default directory and the file name); the server
// does not import the CLI.
const ENV_URLS = [
	'CANNON_PROVIDER_URL',
	'CANNON_RPC_URL',
	'CANNON_REGISTRY_RPC_URL',
	'CANNON_IPFS_URL',
	'CANNON_WRITE_IPFS_URL',
	'CANNON_PUBLISH_IPFS_URL',
] as const;
const SETTINGS_URLS = ['providerUrl', 'rpcUrl', 'ipfsUrl', 'writeIpfsUrl', 'publishIpfsUrl'];
const DEFAULT_DIRECTORY = path.join(os.homedir(), '.local', 'share', 'cannon');
const SETTINGS_FILE = 'settings.json';

/** `frame`, `direct` and other names are not URLs; the CLI also accepts comma lists. */
function urlsOf(value: unknown): string[] {
	const items = Array.isArray(value) ? value : [value];
	return items
		.flatMap((item) => (typeof item === 'string' ? item.split(',') : []))
		.map((item) => item.trim())
		.filter((item) => /^[a-z][a-z0-9+.-]*:\/\//i.test(item));
}

/** Like `untildify` of the CLI: only a leading `~` followed by a separator or the end. */
const untilde = (p: string) => (/^~(?=$|[\\/])/.test(p) ? os.homedir() + p.slice(1) : p);

function readSettings(env: NodeJS.ProcessEnv): unknown {
	try {
		if (env.CANNON_SETTINGS) return JSON.parse(env.CANNON_SETTINGS);
		const dir = env.CANNON_DIRECTORY || DEFAULT_DIRECTORY;
		return JSON.parse(readFileSync(untilde(path.join(dir, SETTINGS_FILE)), 'utf8'));
	} catch {
		return undefined;
	}
}

/**
 * Every URL the CLI can resolve by itself from `env` and its settings file: these can carry a
 * key and are printed by the CLI in error messages. Missing or broken settings add nothing.
 */
export function collectUrlSecrets(env: NodeJS.ProcessEnv): string[] {
	const found = ENV_URLS.flatMap((name) => urlsOf(env[name]));
	const settings = readSettings(env);
	if (typeof settings === 'object' && settings !== null) {
		const s = settings as Record<string, unknown>;
		for (const field of SETTINGS_URLS) found.push(...urlsOf(s[field]));
		if (Array.isArray(s.registries)) {
			for (const reg of s.registries) {
				if (typeof reg === 'object' && reg !== null) {
					found.push(...urlsOf((reg as Record<string, unknown>).rpcUrl));
				}
			}
		}
	}
	return [...new Set(found)];
}
