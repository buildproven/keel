// REQ-CARD-30, REQ-CARD-31: check-card refuses a new workflow marked (new) in paths, which the gate keeps locked
// (REQ-GATE-71), and passes one listed in allowEdits (REQ-CARD-14). BUI-2568: a nightstack card passed check-card with
// `.github/workflows/deploy.yml (new)` and then failed `locked` twice (2026-12-13).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { commit, fixtureRepo, tmp } from './helpers.js';

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-new-workflow-state-');
});

function check(dir, header) {
  const file = join(tmp('keel-new-workflow-card-'), 'BUI-9.md');
  writeFileSync(file, `# BUI-9: deploy\nkind: bug\nsize: S\n${header}\n\n## Requirements\n\n- REQ-1: When add runs, it shall add.\n`);
  return spawnSync(process.execPath, [BIN, 'check-card', file, '--repo', dir, '--base', 'HEAD'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
}

const MESSAGE = '.github/workflows/x.yml is a new workflow: list it in allowEdits without (new) (REQ-CARD-14), not in paths';

test('REQ-CARD-30 check-card fails a new workflow that paths marks (new)', () => {
  const { dir } = fixtureRepo();
  const r = check(dir, 'paths: .github/workflows/x.yml (new), src/add.js');
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`check-card BUI-9: ${MESSAGE}`), r.stderr);
  assert.doesNotMatch(r.stderr, /x\.yml is locked/, 'one message per path');
  const nested = check(dir, 'paths: .github/workflows/deploy.yaml (new)');
  assert.equal(nested.status, 1, nested.stderr);
  assert.ok(nested.stderr.includes('.github/workflows/deploy.yaml is a new workflow'), nested.stderr);
});

test('REQ-CARD-30 check-card does not report a new workflow the repo does not lock, or a new non-workflow file', () => {
  const { dir } = fixtureRepo();
  commit(dir, { 'keel.json': JSON.stringify({ verificationPaths: ['ci/**'] }) }, 'policy');
  const unlocked = check(dir, 'paths: .github/workflows/x.yml (new), src/add.js');
  assert.equal(unlocked.status, 0, unlocked.stderr);
  assert.doesNotMatch(unlocked.stderr, /new workflow/, unlocked.stderr);
  const other = check(dir, 'paths: ci/run.sh (new), .github/workflows/sub/x.txt (new), src/add.js');
  assert.equal(other.status, 0, other.stderr);
  assert.doesNotMatch(other.stderr, /new workflow/, other.stderr);
});

test('REQ-CARD-31 check-card does not report a new workflow listed in allowEdits and not in paths', () => {
  const { dir } = fixtureRepo();
  const r = check(dir, 'paths: src/add.js\nallowEdits: .github/workflows/x.yml');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, /\.github\/workflows\/x\.yml/, r.stderr);
});
