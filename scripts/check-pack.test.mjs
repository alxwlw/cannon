import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packRoots, checkPackage, checkPair } from './check-pack.mjs';

const script = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'check-pack.mjs'
);

test('packRoots groups dist by two segments', () => {
  assert.deepEqual(
    packRoots([
      'dist/src/index.js',
      'dist/bin/cannon.js',
      'src/a.ts',
      'src/b/c.ts',
      'LICENSE',
      'bin/cannon.js',
    ]),
    ['LICENSE', 'bin', 'dist/bin', 'dist/src', 'src']
  );
});

test('packRoots keeps a file directly under dist/ as the dist root', () => {
  assert.deepEqual(packRoots(['dist/index.js', 'dist/src/a.js']), [
    'dist',
    'dist/src',
  ]);
});

test('entry points present pass', () => {
  const r = checkPackage({
    manifest: {
      main: 'dist/src/index.js',
      types: 'dist/src/index.d.ts',
      bin: { cannon: 'bin/cannon.js' },
    },
    files: [
      'package.json',
      'dist/src/index.js',
      'dist/src/index.d.ts',
      'bin/cannon.js',
    ],
  });
  assert.deepEqual(r.errors, []);
});

test('entry points with ./ prefix resolve', () => {
  const r = checkPackage({
    manifest: {
      types: './dist/src/index.d.ts',
      bin: { cannon: './bin/cannon.js' },
    },
    files: ['dist/src/index.d.ts', 'bin/cannon.js'],
  });
  assert.deepEqual(r.errors, []);
});

test('missing main and types fail', () => {
  const r = checkPackage({
    manifest: { main: 'dist/src/index.js', types: './dist/src/index.d.ts' },
    files: ['package.json'],
  });
  assert.deepEqual(r.errors, [
    'main dist/src/index.js is not in the tarball',
    'types dist/src/index.d.ts is not in the tarball',
  ]);
});

test('bin as a string', () => {
  const manifest = { name: '@alxwlw/cannon-cli', bin: 'bin/cannon.js' };
  assert.deepEqual(
    checkPackage({ manifest, files: ['bin/cannon.js'] }).errors,
    []
  );
  assert.deepEqual(checkPackage({ manifest, files: ['package.json'] }).errors, [
    'bin.cannon-cli bin/cannon.js is not in the tarball',
  ]);
});

test('workspace: dependency fails', () => {
  const r = checkPackage({
    manifest: {
      dependencies: { foo: 'workspace:*', bar: '^1.0.0' },
      optionalDependencies: { qux: 'workspace:~' },
      peerDependencies: { baz: 'workspace:^' },
    },
    files: [],
  });
  assert.deepEqual(r.errors, [
    'dependency foo: workspace:* is a workspace: specifier',
    'dependency qux: workspace:~ is a workspace: specifier',
    'dependency baz: workspace:^ is a workspace: specifier',
  ]);
});

test('missing reference root fails', () => {
  const r = checkPackage({
    manifest: {},
    files: ['package.json', 'src/a.ts'],
    referenceFiles: ['package.json', 'src/a.ts', 'error/zod.ts'],
  });
  assert.deepEqual(r.errors, ['root error of the reference is missing']);
  assert.deepEqual(r.removed, ['error/zod.ts']);
});

test('added and removed files are reported, not failed', () => {
  const r = checkPackage({
    manifest: {},
    files: ['src/a.ts', 'src/new.ts'],
    referenceFiles: ['src/a.ts', 'src/old.ts'],
  });
  assert.deepEqual(
    [r.errors, r.added, r.removed],
    [[], ['src/new.ts'], ['src/old.ts']]
  );
});

test('checkPair: cli depends on the builder of the same version', () => {
  const b = { name: '@alxwlw/cannon-builder', version: '0.0.0-pack' };
  const c = {
    name: '@alxwlw/cannon-cli',
    version: '0.0.0-pack',
    dependencies: {
      '@usecannon/builder': 'npm:@alxwlw/cannon-builder@0.0.0-pack',
    },
  };
  assert.deepEqual(checkPair(b, c), []);
  assert.deepEqual(
    checkPair(b, {
      ...c,
      dependencies: {
        '@usecannon/builder': 'npm:@alxwlw/cannon-builder@0.0.0-x',
      },
    }),
    [
      'cli depends on npm:@alxwlw/cannon-builder@0.0.0-x, expected npm:@alxwlw/cannon-builder@0.0.0-pack',
    ]
  );
  assert.deepEqual(checkPair({ ...b, name: '@usecannon/builder' }, c), [
    'builder name is @usecannon/builder, expected @alxwlw/cannon-builder',
  ]);
  assert.deepEqual(checkPair(b, { ...c, name: '@usecannon/cli' }), [
    'cli name is @usecannon/cli, expected @alxwlw/cannon-cli',
  ]);
  assert.deepEqual(checkPair(b, { ...c, version: '1.0.0' }), [
    'versions differ: builder 0.0.0-pack, cli 1.0.0',
  ]);
});

// --- CLI ---

function packJson(name, version, paths) {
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

function makeDirs({ version = '0.0.0-pack', cliFiles } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-pack-'));
  const pack = path.join(tmp, 'pack');
  const ref = path.join(tmp, 'ref');
  fs.mkdirSync(pack);
  fs.mkdirSync(ref);
  const bFiles = ['package.json', 'dist/src/index.js', 'dist/src/index.d.ts'];
  const cFiles = cliFiles ?? [
    'package.json',
    'dist/src/index.js',
    'dist/src/index.d.ts',
    'bin/cannon.js',
  ];
  const bMan = {
    name: '@alxwlw/cannon-builder',
    version,
    main: 'dist/src/index.js',
    types: 'dist/src/index.d.ts',
  };
  const cMan = {
    name: '@alxwlw/cannon-cli',
    version,
    main: 'dist/src/index.js',
    types: './dist/src/index.d.ts',
    bin: { cannon: 'bin/cannon.js' },
    dependencies: {
      '@usecannon/builder': `npm:@alxwlw/cannon-builder@${version}`,
    },
  };
  fs.writeFileSync(
    path.join(pack, 'builder.package.json'),
    JSON.stringify(bMan)
  );
  fs.writeFileSync(path.join(pack, 'cli.package.json'), JSON.stringify(cMan));
  fs.writeFileSync(
    path.join(pack, 'builder.pack.json'),
    packJson(bMan.name, version, bFiles)
  );
  fs.writeFileSync(
    path.join(pack, 'cli.pack.json'),
    packJson(cMan.name, version, cFiles)
  );
  fs.writeFileSync(
    path.join(ref, 'builder.pack.json'),
    packJson(bMan.name, '2.26.1-nonce.4', bFiles)
  );
  fs.writeFileSync(
    path.join(ref, 'cli.pack.json'),
    packJson(cMan.name, '2.26.1-nonce.4', [...bFiles, 'bin/cannon.js'])
  );
  return { tmp, pack, ref };
}

function run(args, env = {}) {
  const e = { ...process.env, ...env };
  delete e.GITHUB_STEP_SUMMARY;
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...e, ...env },
  });
}

test('a good pack dir exits 0 and writes the step summary', () => {
  const { tmp, pack, ref } = makeDirs();
  try {
    const summary = path.join(tmp, 'summary.md');
    const r = run([pack, ref], { GITHUB_STEP_SUMMARY: summary });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(
      r.stdout,
      /@alxwlw\/cannon-cli@0\.0\.0-pack: 4 files; reference 2\.26\.1-nonce\.4: \+0 -0/
    );
    assert.match(fs.readFileSync(summary, 'utf8'), /@alxwlw\/cannon-builder/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('no reference dir skips the comparison', () => {
  const { tmp, pack } = makeDirs();
  try {
    const r = run([pack]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /@alxwlw\/cannon-cli@0\.0\.0-pack: 4 files/);
    assert.doesNotMatch(r.stdout, /reference/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reference file that is not JSON fails', () => {
  const { tmp, pack, ref } = makeDirs();
  try {
    fs.writeFileSync(path.join(ref, 'builder.pack.json'), '');
    const r = run([pack, ref]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /cannot read .*builder\.pack\.json/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a pack dir with a missing entry point exits 1', () => {
  const { tmp, pack, ref } = makeDirs({
    cliFiles: ['package.json', 'dist/src/index.js', 'dist/src/index.d.ts'],
  });
  try {
    const r = run([pack, ref]);
    assert.equal(r.status, 1);
    assert.match(
      r.stdout + r.stderr,
      /error: @alxwlw\/cannon-cli: bin\.cannon bin\/cannon\.js is not in the tarball/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a cli depending on another builder version exits 1 with a pair error', () => {
  const { tmp, pack, ref } = makeDirs();
  try {
    const f = path.join(pack, 'cli.package.json');
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));
    m.dependencies['@usecannon/builder'] = 'npm:@alxwlw/cannon-builder@0.0.0-x';
    fs.writeFileSync(f, JSON.stringify(m));
    const r = run([pack, ref]);
    assert.equal(r.status, 1);
    assert.match(
      r.stdout,
      /error: pair: cli depends on npm:@alxwlw\/cannon-builder@0\.0\.0-x/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a reference with an error instead of a pack list fails', () => {
  const { tmp, pack, ref } = makeDirs();
  try {
    fs.writeFileSync(
      path.join(ref, 'builder.pack.json'),
      JSON.stringify({ error: { code: 'ETARGET' } })
    );
    const r = run([pack, ref]);
    assert.equal(r.status, 1);
    assert.match(
      r.stdout + r.stderr,
      /cannot read .*builder\.pack\.json: no files in the pack list/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a pack dir with an empty pack list fails', () => {
  const { tmp, pack, ref } = makeDirs();
  try {
    fs.writeFileSync(path.join(pack, 'cli.pack.json'), '[]');
    const r = run([pack, ref]);
    assert.equal(r.status, 1);
    assert.match(
      r.stdout + r.stderr,
      /cannot read .*cli\.pack\.json: no files in the pack list/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the report line counts added before removed', () => {
  const { tmp, pack, ref } = makeDirs();
  try {
    // pack has 4 cli files; the reference shares package.json and drops the rest, adds two of its own
    fs.writeFileSync(
      path.join(ref, 'cli.pack.json'),
      packJson('@alxwlw/cannon-cli', '2.26.1-nonce.4', [
        'package.json',
        'dist/src/index.js',
        'dist/src/old1.js',
        'dist/src/old2.js',
      ])
    );
    const r = run([pack, ref]);
    assert.match(
      r.stdout,
      /@alxwlw\/cannon-cli@0\.0\.0-pack: 4 files; reference 2\.26\.1-nonce\.4: \+2 -2/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('errors appear in the step summary', () => {
  const { tmp, pack, ref } = makeDirs({
    cliFiles: ['package.json', 'dist/src/index.js', 'dist/src/index.d.ts'],
  });
  try {
    const summary = path.join(tmp, 'summary.md');
    const r = run([pack, ref], { GITHUB_STEP_SUMMARY: summary });
    assert.equal(r.status, 1);
    assert.match(
      fs.readFileSync(summary, 'utf8'),
      /- error: @alxwlw\/cannon-cli: bin\.cannon bin\/cannon\.js is not in the tarball/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
