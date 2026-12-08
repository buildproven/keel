import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { REGRESSION_TEST, commit, fixtureRepo, tmp } from './helpers.js';

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

/** Run `keel check-card` on a card file outside the repo, as the cards skill drafts one. */
function check(dir, header, kind = 'bug') {
  const file = join(tmp('keel-card-'), 'BUI-9.md');
  writeFileSync(
    file,
    `# BUI-9: add numbers\nkind: ${kind}\nsize: S\n${header}\n\n## Requirements\n\n- REQ-1: When add runs, it shall add.\n`,
  );
  return spawnSync(process.execPath, [BIN, 'check-card', file, '--repo', dir, '--base', 'HEAD'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
}

const PROVABLE = { 'keel.json': JSON.stringify({ testFilesCommand: 'node --test {files}' }) };
const WARN = 'check-card BUI-9: warning: test/basic.test.js is an existing test file in paths; the gate passes an edit of it only';

// machine-setup BUI-1540 (2026-12-07): a card named an existing test file in paths without allowEdits, so the gate needed
// the other family's test-edits verdict (src/gate.js testEditBlocker), and one provider's quota blocked it.
test('REQ-CARD-23 check-card warns on an existing test file in paths that allowEdits does not name', () => {
  const { dir } = fixtureRepo();
  commit(dir, PROVABLE, 'provable');
  const r = check(dir, 'paths: src/add.js, test/basic.test.js');
  assert.equal(r.status, 0, `a warning does not fail the card: ${r.stderr}`);
  assert.ok(r.stderr.includes(WARN), r.stderr);
  assert.match(r.stderr, /approval \(test-edits, REQ-GATE-44\), which one provider's quota can block; add it to allowEdits/);
  assert.match(r.stderr.trimEnd().split('\n').at(-1), /check-card BUI-9: pass/, 'the passing line stays last');

  const missing = check(dir, 'paths: test/basic.test.js, lib/gone.js');
  assert.equal(missing.status, 1, 'a warning leaves the exit of a failing card unchanged');
  assert.ok(missing.stderr.includes(WARN), missing.stderr);

  const onBase = check(dir, 'paths: src/add.js, test/basic.test.js (new)');
  assert.ok(onBase.stderr.includes(WARN), `a (new) mark does not make a file on base new: ${onBase.stderr}`);
});

test('REQ-CARD-23 check-card does not warn when allowEdits names the test or the paths item is not an existing test file', () => {
  const { dir } = fixtureRepo();
  commit(dir, PROVABLE, 'provable');
  for (const header of [
    'paths: src/add.js, test/basic.test.js\nallowEdits: test/basic.test.js',
    'paths: src/add.js, test/basic.test.js\nallowEdits: test/**',
    'paths: src/add.js, test/**',
    'paths: src/add.js, test/',
    'paths: src/add.js, test/fix.test.js (new)',
    'paths: src/add.js',
  ]) {
    const r = check(dir, header);
    assert.equal(r.status, 0, `${header}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /warning/, header);
  }
});

test('REQ-CARD-23 check-card warns only when the gate would ask the other family to approve the edit', () => {
  const { dir } = fixtureRepo();
  const plain = check(dir, 'paths: src/add.js, test/basic.test.js, test/fix.test.js (new)');
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stderr, /warning/, 'without testFilesCommand the gate locks the edit; no approval is asked');

  commit(dir, PROVABLE, 'provable');
  for (const kind of ['chore', 'refactor']) {
    const r = check(dir, 'paths: src/add.js, test/basic.test.js', kind);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /warning/, `a ${kind} card has no red proof, so the gate locks the edit`);
  }

  commit(dir, { 'keel.json': JSON.stringify({ testFilesCommand: 'node --test {files}', approveAllowEdits: false }) }, 'off');
  const off = check(dir, 'paths: src/add.js, test/basic.test.js, test/fix.test.js (new)');
  assert.equal(off.status, 0, off.stderr);
  assert.doesNotMatch(off.stderr, /warning/, 'approveAllowEdits off: no approval is asked');
});

test('REQ-CARD-23 check-card names a test once when another reason already names it', () => {
  const { dir } = fixtureRepo();
  commit(dir, { ...PROVABLE, ...REGRESSION_TEST }, 'provable');
  const r = check(dir, 'paths: src/add.js, test/add.test.js');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.includes('warning: test/add.test.js imports src/add.js'), r.stderr);
  assert.equal(r.stderr.match(/test\/add\.test\.js/g).length, 1, `REQ-CARD-20 already warns: ${r.stderr}`);

  const policy = { testFilesCommand: 'node --test {files}', verificationPaths: ['test/basic.test.js'] };
  commit(dir, { 'keel.json': JSON.stringify(policy) }, 'locked test');
  const locked = check(dir, 'paths: src/add.js, test/basic.test.js');
  assert.equal(locked.status, 1, locked.stderr);
  assert.ok(locked.stderr.includes('test/basic.test.js is locked (verification file)'), locked.stderr);
  assert.doesNotMatch(locked.stderr, /warning: test\/basic\.test\.js/, `REQ-CARD-13 already fails it: ${locked.stderr}`);
});
