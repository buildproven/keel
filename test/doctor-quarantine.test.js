import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { quarantineLines } from '../src/doctor.js';
import { LINEAR_KEY_NAMES } from '../src/env.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const KEEL = fileURLToPath(new URL('../bin/keel.js', import.meta.url));
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

function doctor(quarantine) {
  const { dir } = fixtureRepo();
  const base = commit(dir, {
    'keel.json': JSON.stringify({
      testCommand: 'true',
      testFilesCommand: 'true {files}',
      checks: { test: 'true' },
      review: false,
      quarantine,
    }),
  });
  // No Linear read: a key on this machine would add a network call that can fail the doctor on its own.
  const env = { ...process.env, KEEL_STATE_DIR: tmp() };
  for (const name of LINEAR_KEY_NAMES) delete env[name];
  return spawnSync('node', [KEEL, 'doctor', '--repo', dir, '--base', base], { encoding: 'utf8', env });
}

test('REQ-CLI-27 quarantineLines counts the entries and fails each one whose until is before today', () => {
  const live = { file: 'test/a.test.js', card: 'T-1', until: '2026-12-30' };
  const old = { file: 'test/b.test.js', card: 'T-2', until: '2026-12-29' };
  assert.deepEqual(quarantineLines(fixtureConfig({ quarantine: [live, old] }), '2026-12-30'), [
    { level: 'INFO', text: 'quarantine: 2 entries' },
    { level: 'FAIL', text: 'quarantine: test/b.test.js expired 2026-12-29 (T-2)' },
  ]);
  assert.deepEqual(quarantineLines(fixtureConfig(), '2026-12-30'), [], 'no list, no line');
});

test('REQ-CLI-27 keel doctor prints the entry count for two live entries and exits as before', () => {
  const r = doctor([
    { file: 'test/a.test.js', card: 'T-1', until: day(7) },
    { file: 'test/b.test.js', card: 'T-2', until: day(0) },
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /quarantine: 2 entries/);
  assert.doesNotMatch(r.stdout + r.stderr, /expired/);
});

test('REQ-CLI-27 keel doctor prints a failing line for an expired entry and exits nonzero', () => {
  const until = day(-1);
  const r = doctor([{ file: 'test/a.test.js', card: 'T-1', until }]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, new RegExp(`FAIL quarantine: test/a\\.test\\.js expired ${until} \\(T-1\\)`));
});
