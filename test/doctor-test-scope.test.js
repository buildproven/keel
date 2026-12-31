// REQ-CLI-28: keel doctor names the test scope the repo's gates use (BUI-2697).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commit, fixtureRepo, tmp } from './helpers.js';

const KEEL = fileURLToPath(new URL('../bin/keel.js', import.meta.url));
const BASE = { checks: { test: 'true' }, testCommand: 'node --test', testFilesCommand: 'node --test {files}', review: false };

// Stand-ins for `vitest` and `next` that pass, so the chained script runs green and only the scope line is checked.
function stubBin() {
  const bin = tmp('doctor-scope-bin-');
  for (const name of ['vitest', 'next']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

function doctor(cfg, files = {}) {
  const { dir } = fixtureRepo();
  const base = commit(dir, { ...files, 'keel.json': JSON.stringify({ ...BASE, ...cfg }) });
  const env = { ...process.env, KEEL_STATE_DIR: tmp(), PATH: `${stubBin()}${delimiter}${process.env.PATH}` };
  delete env.LINEAR_API_KEY;
  const r = spawnSync('node', [KEEL, 'doctor', '--repo', dir, '--base', base], { encoding: 'utf8', env });
  const out = r.stdout + r.stderr;
  return { status: r.status, out, lines: out.split('\n').filter((l) => l.includes('test scope:')) };
}

const CASES = [
  ['testScope "full"', { testScope: 'full' }, {}, 'keel: INFO test scope: full (keel.json testScope)'],
  ['no testFilesCommand', { testFilesCommand: undefined }, {}, 'keel: INFO test scope: full (no testFilesCommand)'],
  [
    'npm test whose script chains a build',
    { testCommand: 'npm test', testFilesCommand: 'npx vitest run {files}' },
    { 'package.json': JSON.stringify({ scripts: { test: 'vitest run && next build' } }) },
    'keel: INFO test scope: full (testCommand chains commands: vitest run && next build): move build steps to checks to run affected tests',
  ],
  [
    'testScope "runner"',
    { testScope: 'runner' },
    {},
    'keel: INFO test scope: runner (keel.json testScope: the test command scopes itself by KEEL_CHANGED_PATHS)',
  ],
  [
    'plain node --test with one regressionTests glob',
    { regressionTests: ['test/smoke.test.js'] },
    {},
    'keel: INFO test scope: affected (changed tests, the tests that reach a changed path, and 1 regressionTests globs; full suite on the triggers in DESIGN §6.7)',
  ],
];

for (const [name, cfg, files, line] of CASES)
  test(`REQ-CLI-28 keel doctor prints the test scope line for ${name} and still exits 0`, () => {
    const r = doctor(cfg, files);
    assert.deepEqual(r.lines, [line], r.out);
    assert.equal(r.status, 0, r.out);
  });

test('REQ-CLI-28 a chained test command longer than 80 characters is cut to 80 in the doctor line', () => {
  const script = `vitest run && next build --${'x'.repeat(100)}`;
  const r = doctor(
    { testCommand: 'npm test', testFilesCommand: 'npx vitest run {files}' },
    { 'package.json': JSON.stringify({ scripts: { test: script } }) },
  );
  const m = r.lines[0]?.match(
    /^keel: INFO test scope: full \(testCommand chains commands: (.*)\): move build steps to checks to run affected tests$/,
  );
  assert.ok(m, r.out);
  assert.equal(m[1].length, 80);
  assert.ok(script.startsWith(m[1].slice(0, 79)));
  assert.equal(r.status, 0, r.out);
});
