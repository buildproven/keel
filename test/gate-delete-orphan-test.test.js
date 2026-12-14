import assert from 'node:assert/strict';
import { test } from 'node:test';
import { staticStage } from '../src/gate.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

process.env.KEEL_STATE_DIR = tmp('keel-state-');

// Fixture sources are built from parts: a line that starts with a test call in this file would read as a test title
// (REQ-TRACE-1).
const src = (...lines) => `${lines.join('\n')}\n`;
const A_TEST = src(
  "import assert from 'node:assert';",
  "import { test } from 'node:test';",
  "import { a } from '../src/a.js';",
  "test('a is 1', () => assert.equal(a, 1));",
);
const BASE = {
  'src/a.js': 'export const a = 1;\n',
  'src/b.js': 'export const b = 2;\n',
  'test/a.test.js': A_TEST,
  'test/b.test.js': src("import assert from 'node:assert';", "import { b } from '../src/b.js';", 'assert.equal(b, 2);'),
};

const card = (allowEdits = [], approvedEdits = []) => ({
  id: 'c1',
  kind: 'chore',
  size: 'S',
  paths: [],
  allowEdits,
  approvedEdits,
  acceptance: [],
  heldOut: null,
  text: '# c1\n\nMove src/a.js out of the repo.\n',
});

// An allowEdits path the other family approved in the run (REQ-RUN-30) is still proved (REQ-GATE-44).
const APPROVED = card(['test/a.test.js'], ['test/a.test.js']);

/** The `locked` stage after `files` change on a fresh fixture repo. */
function locked(files, c, base = BASE) {
  const { dir, base: sha } = fixtureRepo(base);
  commit(dir, files);
  return staticStage({ repo: dir, base: sha, card: c, config: fixtureConfig() }).find((r) => r.name === 'locked');
}

test('REQ-GATE-92 deleting a module and its only test, which allowEdits names, passes with the proof text', () => {
  const r = locked({ 'src/a.js': null, 'test/a.test.js': null }, card(['test/a.test.js']));
  assert.equal(r.pass, true, JSON.stringify(r.problems));
  assert.deepEqual(
    r.relaxed?.map((x) => [x.path, x.rule, x.proof]),
    [['test/a.test.js', 'existing-test-changed', 'deleted with its code: test/a.test.js (src/a.js)']],
  );
});

test('REQ-GATE-92 a deleted test that an approved allowEdits names passes when its code is deleted too', () => {
  const r = locked({ 'src/a.js': null, 'test/a.test.js': null }, APPROVED);
  assert.equal(r.pass, true, JSON.stringify(r.problems));
  assert.equal(r.relaxed[0].proof, 'deleted with its code: test/a.test.js (src/a.js)');
});

test('REQ-GATE-92 a deleted test names every relative file it imports or requires, each deleted', () => {
  const base = {
    ...BASE,
    'src/c.cjs': 'module.exports = 3;\n',
    'test/a.test.js': src(A_TEST, "const c = require('../src/c.cjs');", "import('node:fs');"),
  };
  const r = locked({ 'src/a.js': null, 'src/c.cjs': null, 'test/a.test.js': null }, APPROVED, base);
  assert.equal(r.pass, true, JSON.stringify(r.problems));
  assert.equal(r.relaxed[0].proof, 'deleted with its code: test/a.test.js (src/a.js, src/c.cjs)');
});

test('REQ-GATE-93 deleting only the test, whose code stays on head, keeps the lock', () => {
  const r = locked({ 'test/a.test.js': null }, APPROVED);
  assert.equal(r.pass, false);
  assert.deepEqual(
    r.problems.map((p) => [p.rule, p.path, p.status]),
    [['existing-test-changed', 'test/a.test.js', 'D']],
  );
  assert.match(r.problems[0].why, /src\/a\.js/);
});

test('REQ-GATE-93 a deleted test that imports one deleted and one kept file keeps the lock', () => {
  const base = { ...BASE, 'test/a.test.js': src(A_TEST, "import { b } from '../src/b.js';") };
  const r = locked({ 'src/a.js': null, 'test/a.test.js': null }, APPROVED, base);
  assert.equal(r.pass, false);
  assert.match(r.problems[0].why, /src\/b\.js/);
});

test('REQ-GATE-93 deleting the module and its test without the allowEdits line keeps the lock', () => {
  const r = locked({ 'src/a.js': null, 'test/a.test.js': null }, card());
  assert.equal(r.pass, false);
  assert.deepEqual(
    r.problems.map((p) => [p.rule, p.path, p.status]),
    [['existing-test-changed', 'test/a.test.js', 'D']],
  );
});

test('REQ-GATE-93 a deleted test that imports only packages keeps the lock', () => {
  const base = {
    ...BASE,
    'test/a.test.js': src("import assert from 'node:assert';", "import { test } from 'node:test';", 'assert.ok(true);'),
  };
  const r = locked({ 'src/a.js': null, 'test/a.test.js': null }, APPROVED, base);
  assert.equal(r.pass, false);
  assert.match(r.problems[0].why, /imports no relative repo file/);
});

test('REQ-GATE-93 a human allowEdits test deleted without its code stays exempt as before (REQ-GATE-4), with no proof text', () => {
  const r = locked({ 'test/a.test.js': null }, card(['test/a.test.js']));
  assert.equal(r.pass, true, JSON.stringify(r.problems));
  assert.equal(r.relaxed, undefined);
});

test('REQ-GATE-93 a deleted approved test whose code moved to a new path keeps the lock', () => {
  // A moved file reads as deleted at its old path in a --no-renames diff; git's rename detection finds the move.
  const r = locked({ 'src/a.js': null, 'src/z.js': BASE['src/a.js'], 'test/a.test.js': null }, APPROVED);
  assert.equal(r.pass, false);
  assert.match(r.problems[0].why, /moved: src\/a\.js to src\/z\.js/);
});
