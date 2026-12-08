// Shared by check-pack.test.mjs and check-pack.mcp.test.mjs: a pack dir and a reference dir on disk.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function packJson(name, version, paths) {
	return JSON.stringify([
		{
			name,
			version,
			filename: 'x.tgz',
			entryCount: paths.length,
			unpackedSize: 1,
			files: paths.map((p) => ({ path: p, size: 1, mode: 420 })),
		},
	]);
}

/**
 * Writes `<dir>.package.json` and `<dir>.pack.json` into a fresh `pack` dir for every entry of
 * `packages` (`{ manifest, files, ref?: { version, files } }`), and `<dir>.pack.json` into a
 * fresh `ref` dir for every entry that has a `ref`.
 */
export function makePackDirs(prefix, packages) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	const pack = path.join(tmp, 'pack');
	const ref = path.join(tmp, 'ref');
	fs.mkdirSync(pack);
	fs.mkdirSync(ref);
	for (const [dir, { manifest, files, ref: reference }] of Object.entries(packages)) {
		const { name, version } = manifest;
		fs.writeFileSync(path.join(pack, `${dir}.package.json`), JSON.stringify(manifest));
		fs.writeFileSync(path.join(pack, `${dir}.pack.json`), packJson(name, version, files));
		if (reference) {
			fs.writeFileSync(
				path.join(ref, `${dir}.pack.json`),
				packJson(name, reference.version, reference.files),
			);
		}
	}
	return { tmp, pack, ref };
}
