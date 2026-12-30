import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { commit, fixtureRepo, tmp } from './helpers.js';

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const keel = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env } });

function cardFile(paths) {
  const file = join(tmp('keel-card-'), 'BUI-9.md');
  writeFileSync(
    file,
    `# BUI-9: add numbers\nkind: bug\nsize: S\npaths: ${paths}\n\n## Requirements\n\n- REQ-1: When add runs, it shall add.\n`,
  );
  return file;
}

/** `n` test files `test/<prefix>1.test.js` … that import `source` (a `src/<name>.js` path). */
const importers = (prefix, source, n) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`test/${prefix}${i + 1}.test.js`, `import * as m from '../${source}';\nexport { m };\n`]),
  );

const warnings = (stderr) => stderr.split('\n').filter((l) => l.includes('warning:'));

// BUI-2893 (2026-12-28): a card on src/gate.js printed 80 import warnings, one per test, which hid the other warnings.
test('REQ-CARD-32 check-card groups more than three tests that import one source on one line', () => {
  const { dir } = fixtureRepo();
  commit(dir, { ...importers('a', 'src/add.js', 4), 'src/sub.js': 'export const sub = 1;\n', ...importers('s', 'src/sub.js', 5) }, 'tests');

  const r = keel(['check-card', cardFile('src/add.js, src/sub.js, test/fix.test.js (new)'), '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 0, `a warning does not fail the card: ${r.stderr}`);
  assert.deepEqual(
    warnings(r.stderr),
    [
      'keel: check-card BUI-9: warning: 4 tests import src/add.js (test/a1.test.js, test/a2.test.js, test/a3.test.js, …); add the ones the change must edit to allowEdits',
      'keel: check-card BUI-9: warning: 5 tests import src/sub.js (test/s1.test.js, test/s2.test.js, test/s3.test.js, …); add the ones the change must edit to allowEdits',
    ],
    'one line per source, with the count and the first three names',
  );
  assert.match(r.stderr.trimEnd().split('\n').at(-1), /check-card BUI-9: pass/, 'the passing line stays last');

  const failing = keel(['check-card', cardFile('src/add.js, lib/gone.js'), '--repo', dir, '--base', 'HEAD']);
  assert.equal(failing.status, 1, 'a grouped warning leaves the exit of a failing card unchanged');
  assert.ok(failing.stderr.includes('warning: 4 tests import src/add.js ('), failing.stderr);
});

test('REQ-CARD-32 check-card prints one line per test when three or fewer import a source', () => {
  const { dir } = fixtureRepo();
  commit(dir, importers('a', 'src/add.js', 3), 'tests');
  const r = keel(['check-card', cardFile('src/add.js'), '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    warnings(r.stderr),
    [1, 2, 3].map(
      (i) =>
        `keel: check-card BUI-9: warning: test/a${i}.test.js imports src/add.js; it likely needs allowEdits (add it, or say in the card why the fix leaves it unchanged)`,
    ),
  );
});
