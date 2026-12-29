import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gate } from '../src/gate.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

process.env.KEEL_STATE_DIR = tmp('keel-state-');

const src = (...lines) => `${lines.join('\n')}\n`;
const RUN = 'for f in {files}; do node "$f" || exit 1; done';
// The suite names each file it runs, so the red proof runs only the new test on base (REQ-GATE-33).
const SUITE = 'for f in tests/*.test.js; do echo "$f"; node "$f" || exit 1; done';
const ASSERT = "import assert from 'node:assert/strict';";
const X = "import { x } from '../src/x.js';";
// On base x() is 1 and the shared helper pins that; the fix makes it 2, so the helper must change with it.
const BASE = {
  'src/x.js': 'export const x = () => 1;\n',
  'tests/support.js': 'export const expected = 1;\n',
  'tests/x.test.js': src(ASSERT, X, "import { expected } from './support.js';", 'assert.strictEqual(x(), expected);'),
};
const FIX = {
  'src/x.js': 'export const x = () => 2;\n',
  'tests/support.js': 'export const expected = 2;\n',
  // The red proof's new test (REQ-GATE-3), which fails on base.
  'tests/y.test.js': src(ASSERT, X, 'assert.strictEqual(x(), 2);'),
};
const card = {
  id: 'c1',
  kind: 'bug',
  size: 'S',
  paths: [],
  allowEdits: ['tests/support.js'],
  approvedEdits: ['tests/support.js'],
  acceptance: [],
  heldOut: null,
  text: '# c1\n\n- REQ-X-1: x shall be 2.\n',
};
/** A reviewer tier that approves the test-edit question and passes the code review. */
const reviewer = {
  provider: 'exec',
  family: 'codex',
  model: 'exec-codex',
  effort: 'high',
  command: [
    'node',
    '-e',
    `const p = require('fs').readFileSync(0, 'utf8');
console.log(p.includes('changed existing test files') ? 'APPROVE: REQ-X-1 makes x 2, so the helper value follows' : 'VERDICT: pass');
console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.02, usage: { input_tokens: 5, output_tokens: 1 } }));`,
  ],
};

function run(base, head, suite = SUITE) {
  const { dir, base: sha } = fixtureRepo(base);
  commit(dir, head);
  const config = fixtureConfig({
    checks: { test: suite },
    testCommand: suite,
    heldOutCommand: suite,
    testFilesCommand: RUN,
    review: true,
    tiers: [reviewer],
  });
  const receipt = gate({ repo: dir, base: sha, card, config, reviewer });
  return { receipt, stage: (name) => receipt.results.find((r) => r.name === name) };
}

test('REQ-GATE-116 an approved helper edit is proved through the test files that import it', () => {
  const { receipt, stage } = run(BASE, FIX);
  const proof = stage('test-edit-proof');
  assert.equal(proof.pass, true, JSON.stringify(proof, null, 1));
  assert.deepEqual(proof.files, ['tests/support.js']);
  // The review still judges the helper's own diff.
  assert.deepEqual(stage('test-edits').files, ['tests/support.js']);
  assert.equal(receipt.pass, true, JSON.stringify(receipt.results, null, 1));
});

test('REQ-GATE-116 a helper edit the change does not need fails through its importers', () => {
  // The helper gains a value, but the test that imports it passes on base with it: the change does not need the edit.
  const head = { 'src/x.js': FIX['src/x.js'], 'tests/y.test.js': FIX['tests/y.test.js'] };
  head['tests/support.js'] = src('export const expected = 1;', 'export const unused = 3;');
  head['tests/x.test.js'] = src(ASSERT, "import { expected } from './support.js';", 'assert.strictEqual(1, expected);');
  const base = { ...BASE, 'tests/x.test.js': head['tests/x.test.js'] };
  const proof = run(base, head).stage('test-edit-proof');
  assert.equal(proof.pass, false);
  assert.deepEqual(proof.problems, [
    {
      rule: 'existing-test-changed',
      path: 'tests/support.js',
      why: 'passes through tests/x.test.js on base, so the change does not need the edit',
    },
  ]);
});

test('REQ-GATE-114 an unimported helper fails with its why', () => {
  const base = { ...BASE, 'tests/x.test.js': src(ASSERT, X, 'assert.ok(x() > 0);') };
  const proof = run(base, FIX).stage('test-edit-proof');
  assert.equal(proof.pass, false);
  assert.deepEqual(proof.problems, [
    { rule: 'existing-test-changed', path: 'tests/support.js', why: 'tests/support.js is a test helper no test file imports' },
  ]);
});

test('REQ-GATE-116 a helper only a new test imports has no base run, so a replaced line is not proved', () => {
  // On base no test imports the helper; on head only the new test does. Running it on base, where it is missing, must
  // not read as the helper failing there.
  const base = { ...BASE, 'tests/x.test.js': src(ASSERT, X, 'assert.ok(x() > 0);') };
  const head = {
    ...FIX,
    'tests/y.test.js': src(ASSERT, X, "import { expected } from './support.js';", 'assert.strictEqual(x(), expected);'),
  };
  const proof = run(base, head).stage('test-edit-proof');
  assert.equal(proof.pass, false);
  assert.deepEqual(proof.problems, [
    {
      rule: 'existing-test-changed',
      path: 'tests/support.js',
      why: 'passes through tests/y.test.js on base, so the change does not need the edit',
    },
  ]);
});

test('REQ-GATE-116 with no runnable test name on head, the edited file runs alone as before', () => {
  // As cargo's tests/*.rs: no file has a test-file name, so a test cannot be told from a helper.
  const base = { 'src/x.js': BASE['src/x.js'], 'tests/support.js': BASE['tests/support.js'] };
  const head = { 'src/x.js': FIX['src/x.js'], 'tests/support.js': FIX['tests/support.js'], 'tests/new.js': FIX['tests/y.test.js'] };
  const proof = run(base, head, 'for f in tests/*.js; do echo "$f"; node "$f" || exit 1; done').stage('test-edit-proof');
  assert.equal(proof.pass, false);
  assert.deepEqual(proof.problems, [
    { rule: 'existing-test-changed', path: 'tests/support.js', why: 'passes alone on base, so the change does not need the edit' },
  ]);
});
