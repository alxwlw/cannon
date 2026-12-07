// Checks what `DRY_RUN=1 PACK_OUT=<dir> scripts/publish-fork.sh` saved: the rewritten manifests and the
// `npm pack --dry-run --json` file lists of @alxwlw/cannon-{builder,cli}, optionally against the same
// lists of a published tag.
// Usage: node scripts/check-pack.mjs <pack-dir> [<reference-dir>]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PACKAGES = [
  { dir: 'builder', name: '@alxwlw/cannon-builder' },
  { dir: 'cli', name: '@alxwlw/cannon-cli' },
];

const strip = (p) => p.replace(/^\.\//, '');

/** Sorted unique roots: the first path segment, two segments under dist/. */
export function packRoots(paths) {
  const roots = new Set();
  for (const p of paths) {
    const seg = strip(p).split('/');
    roots.add(
      seg[0] === 'dist' && seg.length > 2 ? seg.slice(0, 2).join('/') : seg[0]
    );
  }
  return [...roots].sort();
}

export function checkPackage({ manifest, files, referenceFiles }) {
  const errors = [];
  const have = new Set(files.map(strip));
  const need = (label, p) => {
    if (typeof p === 'string' && !have.has(strip(p)))
      errors.push(`${label} ${strip(p)} is not in the tarball`);
  };
  need('main', manifest.main);
  need('types', manifest.types);
  if (typeof manifest.bin === 'string') {
    need(
      `bin.${String(manifest.name ?? '').replace(/^@[^/]+\//, '')}`,
      manifest.bin
    );
  } else if (manifest.bin) {
    for (const [name, p] of Object.entries(manifest.bin))
      need(`bin.${name}`, p);
  }
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      if (String(spec).startsWith('workspace:')) {
        errors.push(`dependency ${name}: ${spec} is a workspace: specifier`);
      }
    }
  }
  let added = [];
  let removed = [];
  if (referenceFiles) {
    const ref = new Set(referenceFiles.map(strip));
    added = [...have].filter((p) => !ref.has(p)).sort();
    removed = [...ref].filter((p) => !have.has(p)).sort();
    const haveRoots = new Set(packRoots(files));
    for (const root of packRoots(referenceFiles)) {
      if (!haveRoots.has(root))
        errors.push(`root ${root} of the reference is missing`);
    }
  }
  return { errors, added, removed };
}

export function checkPair(builderManifest, cliManifest) {
  const errors = [];
  if (builderManifest.name !== PACKAGES[0].name) {
    errors.push(
      `builder name is ${builderManifest.name}, expected ${PACKAGES[0].name}`
    );
  }
  if (cliManifest.name !== PACKAGES[1].name) {
    errors.push(
      `cli name is ${cliManifest.name}, expected ${PACKAGES[1].name}`
    );
  }
  if (builderManifest.version !== cliManifest.version) {
    errors.push(
      `versions differ: builder ${builderManifest.version}, cli ${cliManifest.version}`
    );
  }
  const expected = `npm:${PACKAGES[0].name}@${builderManifest.version}`;
  const actual = cliManifest.dependencies?.['@usecannon/builder'];
  if (actual !== expected)
    errors.push(`cli depends on ${actual}, expected ${expected}`);
  return errors;
}

function readJson(file, errors) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) throw new Error('file is empty');
    return JSON.parse(text);
  } catch (e) {
    errors.push(`cannot read ${file}: ${e.message}`);
    return undefined;
  }
}

function main(argv) {
  const [packDir, refDir] = argv;
  if (!packDir) {
    console.error(
      'usage: node scripts/check-pack.mjs <pack-dir> [<reference-dir>]'
    );
    return 2;
  }
  const all = [];
  const report = [];
  const manifests = {};
  const results = [];
  for (const { dir, name } of PACKAGES) {
    const errors = [];
    const manifest = readJson(
      path.join(packDir, `${dir}.package.json`),
      errors
    );
    const pack = readJson(path.join(packDir, `${dir}.pack.json`), errors);
    const ref = refDir
      ? readJson(path.join(refDir, `${dir}.pack.json`), errors)
      : undefined;
    manifests[dir] = manifest;
    let line = `${name}: no data`;
    let res = { added: [], removed: [] };
    let files;
    try {
      files = pack?.[0]?.files?.map((f) => f.path);
      if (pack && !files) throw new Error('no files in the pack list');
    } catch (e) {
      errors.push(
        `cannot read ${path.join(packDir, `${dir}.pack.json`)}: ${e.message}`
      );
    }
    let referenceFiles;
    if (refDir && ref) {
      referenceFiles = ref[0]?.files?.map((f) => f.path);
      if (!referenceFiles) {
        errors.push(
          `cannot read ${path.join(
            refDir,
            `${dir}.pack.json`
          )}: no files in the pack list`
        );
      }
    }
    if (manifest && files) {
      res = checkPackage({ manifest, files, referenceFiles });
      errors.push(...res.errors);
      line = `${manifest.name}@${manifest.version}: ${files.length} files`;
      if (referenceFiles) {
        line += `; reference ${ref[0].version}: +${res.added.length} -${res.removed.length}`;
      }
    }
    all.push(...errors.map((e) => `error: ${name}: ${e}`));
    report.push(line);
    results.push({
      name,
      line,
      res,
      files,
      manifest,
      refVersion: ref?.[0]?.version,
    });
  }
  if (manifests.builder && manifests.cli) {
    all.push(
      ...checkPair(manifests.builder, manifests.cli).map(
        (e) => `error: pair: ${e}`
      )
    );
  }
  for (const l of report) console.log(l);
  for (const e of all) console.log(e);

  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    let md =
      '| package | version | files | reference | added | removed |\n|---|---|---|---|---|---|\n';
    for (const r of results) {
      md += `| ${r.name} | ${r.manifest?.version ?? '?'} | ${
        r.files?.length ?? '?'
      } | ${r.refVersion ?? '-'} | ${r.res.added.length} | ${
        r.res.removed.length
      } |\n`;
    }
    for (const r of results) {
      if (!r.refVersion) continue;
      const list = (xs) =>
        xs.length ? xs.map((p) => `- \`${p}\``).join('\n') : '- none';
      md += `\n<details><summary>${r.name}: files against ${
        r.refVersion
      }</summary>\n\nAdded:\n\n${list(r.res.added)}\n\nRemoved:\n\n${list(
        r.res.removed
      )}\n\n</details>\n`;
    }
    if (all.length) md += `\n${all.map((e) => `- ${e}`).join('\n')}\n`;
    fs.appendFileSync(summary, md);
  }
  return all.length ? 1 : 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = main(process.argv.slice(2));
}
