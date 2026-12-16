import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { tmp } from './helpers.js';

const BIN = resolve('bin/keel.js');

/** A fresh repo with `git init` and no commit; files are written to the working tree only. */
function unbornRepo(files = {}) {
  const dir = tmp('keel-unborn-');
  const r = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const keelTest = (repo) =>
  spawnSync(process.execPath, [BIN, 'test', '--repo', repo], {
    encoding: 'utf8',
    env: { ...process.env, KEEL_STATE_DIR: tmp('keel-state-'), KEEL_GATE_SLOTS: '1' },
  });

test('REQ-SLOT-6 keel test in a repo with no commits does not throw: it runs testCommand from the working-tree keel.json', () => {
  const probe = `node -e "console.log('ran:'+require('fs').existsSync('t.txt'));process.exit(3)"`;
  const dir = unbornRepo({ 'keel.json': JSON.stringify({ checks: { test: probe }, testCommand: probe }), 't.txt': 'x' });
  const r = keelTest(dir);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /^ran:true$/m, 'testCommand ran in the working tree');
  assert.doesNotMatch(r.stderr, /ls-tree|\n\s+at /, 'no git stack trace');
});

test('REQ-SLOT-6 keel test from a subdirectory of a repo with no commits reads keel.json at the work tree top', () => {
  const probe = `node -e "process.exit(5)"`;
  const dir = unbornRepo({ 'keel.json': JSON.stringify({ checks: { test: probe }, testCommand: probe }) });
  mkdirSync(join(dir, 'sub'));
  const r = keelTest(join(dir, 'sub'));
  assert.equal(r.status, 5, r.stderr);
});

test('REQ-SLOT-6 keel test in a repo with no commits and no keel.json exits 2 naming "no commits yet"', () => {
  const r = keelTest(unbornRepo());
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /no commits yet/);
  assert.doesNotMatch(r.stderr, /ls-tree|\n\s+at /, 'no git stack trace');
});
