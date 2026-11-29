import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { readLedger } from '../src/ledger.js';
import { formatRecurring, recurring } from '../src/recur.js';
import { describeStop, run } from '../src/run.js';
import { BUGGY, FIXED_SRC, FIXTURE_TEST, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const card = parseCard('# T-77: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const FILES = 'for f in {files}; do node "$f" || exit 1; done';
// A test file no card here touches that fails on base and on head.
const RED = { 'test/red.test.js': "import assert from 'node:assert';\nassert.ok(false, 'red everywhere');\n" };
// A test file that fails only in the whole suite: the full command sets KEEL_FULL, the files command does not (load).
const LOADED = { 'test/loaded.test.js': "import assert from 'node:assert';\nassert.ok(!process.env.KEEL_FULL, 'fails under load');\n" };
const FULL = `KEEL_FULL=1 sh -c '${FIXTURE_TEST}'`;
const config = (over = {}) => fixtureConfig({ testFilesCommand: FILES, ...over });
const testStage = (r) => r.results.find((s) => s.name === 'test');

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

test('REQ-GATE-77 an untouched test that fails on base too is test-red-on-base, naming that file', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...RED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const r = gate({ repo: dir, base, card, config: config() });
  const s = testStage(r);
  assert.equal(s.pass, false, JSON.stringify(r.results, null, 2));
  assert.deepEqual(s.files, ['test/red.test.js']);
  assert.deepEqual(s.problems, [{ rule: 'test-red-on-base', files: ['test/red.test.js'] }]);
});

test('REQ-GATE-77 an untouched test that fails only in the full run is test-load-flaky', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...LOADED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const r = gate({ repo: dir, base, card, config: config({ checks: { test: FULL }, testCommand: FULL }) });
  const s = testStage(r);
  assert.equal(s.pass, false, JSON.stringify(r.results, null, 2));
  assert.deepEqual(s.files, ['test/loaded.test.js']);
  assert.deepEqual(s.problems, [{ rule: 'test-load-flaky', files: ['test/loaded.test.js'] }]);
});

test("REQ-GATE-77 the card's own changed test failing gets no new rule, and files names it", () => {
  const { dir, base } = fixtureRepo();
  commit(dir, REGRESSION_TEST); // the new test, without the fix: it fails on head
  const r = gate({ repo: dir, base, card, config: config() });
  const s = testStage(r);
  assert.equal(s.pass, false);
  assert.deepEqual(s.files, ['test/add.test.js']);
  assert.deepEqual(s.problems, []);
});

test("REQ-GATE-77 a failing set with the card's own changed test in it gets no new rule", () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...RED });
  commit(dir, REGRESSION_TEST);
  const all = 'rc=0; for f in test/*.js; do node "$f" || rc=1; done; exit $rc';
  const r = gate({ repo: dir, base, card, config: config({ checks: { test: all }, testCommand: all }) });
  const s = testStage(r);
  assert.deepEqual(s.files, ['test/add.test.js', 'test/red.test.js']);
  assert.deepEqual(s.problems, []);
});

test('REQ-GATE-77 an untouched test the change breaks (fails alone on head, passes on base) gets no new rule', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...REGRESSION_TEST, ...FIXED_SRC });
  commit(dir, { 'src/add.js': 'export const add = (a, b) => a * b;\n' });
  const r = gate({ repo: dir, base, card, config: config() });
  const s = testStage(r);
  assert.equal(s.pass, false);
  assert.deepEqual(s.files, ['test/add.test.js']);
  assert.deepEqual(s.problems, []);
});

test('REQ-GATE-77 without testFilesCommand the failing files are named but not classified', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...RED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const r = gate({ repo: dir, base, card, config: fixtureConfig() });
  const s = testStage(r);
  assert.deepEqual(s.files, ['test/red.test.js']);
  assert.deepEqual(s.problems, []);
});

test('REQ-GATE-77 a base run of the files that cannot start (exit 127) is inconclusive: no new rule', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...RED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const r = gate({ repo: dir, base, card, config: config({ testFilesCommand: 'exit 127 # {files}' }) });
  const s = testStage(r);
  assert.deepEqual(s.files, ['test/red.test.js']);
  assert.deepEqual(s.problems, []);
});

test('REQ-GATE-77 the regression-on-head stage is classified too, beside its own rule', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...RED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const r = gate({ repo: dir, base, card, config: config({ checks: {} }) });
  const s = r.results.find((x) => x.name === 'regression-on-head');
  assert.deepEqual(s.files, ['test/red.test.js']);
  assert.deepEqual(s.problems, [{ rule: 'regression-fails-on-head' }, { rule: 'test-red-on-base', files: ['test/red.test.js'] }]);
});

test('REQ-GATE-77 keel report --recur counts test test-red-on-base and test test-load-flaky', () => {
  const at = '2026-11-28T00:00:00.000Z';
  const receipt = (id, rule) => ({
    card: id,
    pass: false,
    at,
    results: [{ name: 'test', pass: false, problems: [{ rule, files: ['t'] }] }],
  });
  const receipts = ['A', 'B', 'C'].flatMap((id) => [receipt(id, 'test-red-on-base'), receipt(id, 'test-load-flaky')]);
  const text = formatRecurring(recurring(receipts, { now: new Date('2026-11-29T00:00:00Z') }), 14);
  assert.match(text, /test test-red-on-base: 3 gates, 3 cards/);
  assert.match(text, /test test-load-flaky: 3 gates, 3 cards/);
});

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const scripted = (modes, model) => {
  const file = join(tmp('keel-script-'), 'script.json');
  writeFileSync(file, JSON.stringify(modes));
  return { provider: 'exec', model, effort: 'high', command: ['node', FAKE, 'script', file] };
};

test('REQ-RUN-75 a keel run whose gate returns test-red-on-base does not start the next tier', () => {
  const logFile = join(tmp('keel-log-'), 'calls.jsonl');
  process.env.KEEL_FAKE_LOG = logFile;
  const { dir } = fixtureRepo({ ...BUGGY, ...RED });
  const tiers = [scripted(['good'], 'cheap'), scripted(['good'], 'strong')];
  const log = [];
  const r = run({ repo: dir, card, config: config({ tiers, learnStart: false }), log: (m) => log.push(m) });
  assert.equal(r.pass, false);
  assert.equal(r.stopped, 'base-red', r.failure);
  assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 1, 'one worker call: no escalation');
  assert.deepEqual(r.baseRed.files, ['test/red.test.js']);
  assert.equal(r.baseRed.class, 'test-red-on-base');
  assert.match(r.failure.split('\n')[0], /^test-red-on-base: `test\/red\.test\.js` fails on `main` \([0-9a-f]{12}\) too/);
  assert.ok(
    log.some((m) => /test-red-on-base: `test\/red\.test\.js`/.test(m)),
    'the class and the files are logged',
  );
  const rows = readLedger().filter((x) => x.card === 'T-77' && x.tier !== undefined && !x.role);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].workerStatus, 'base-red', 'the attempt says nothing about the model (REQ-RUN-21)');
  assert.ok(!rows[0].regated, 'a test red on base is not gated again: the same head cannot turn it green');
  assert.ok(r.worktree && existsSync(r.worktree));
});

test('REQ-RUN-75 a keel run whose gate returns test-load-flaky does not start the next tier', () => {
  const logFile = join(tmp('keel-log-'), 'calls.jsonl');
  process.env.KEEL_FAKE_LOG = logFile;
  const { dir } = fixtureRepo({ ...BUGGY, ...LOADED });
  const tiers = [scripted(['good'], 'cheap'), scripted(['good'], 'strong')];
  const log = [];
  const over = { tiers, learnStart: false, checks: { test: FULL }, testCommand: FULL };
  const r = run({ repo: dir, card, config: config(over), log: (m) => log.push(m) });
  assert.equal(r.stopped, 'test-load-flaky', r.failure);
  assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 1, 'one worker call: no escalation');
  assert.equal(r.baseRed, undefined, 'poll must not route a load-only failure as a test that fails on base');
  assert.deepEqual(r.testFailure.files, ['test/loaded.test.js']);
  assert.equal(r.testFailure.class, 'test-load-flaky');
  assert.match(r.failure.split('\n')[0], /^test-load-flaky: `test\/loaded\.test\.js` fails only in the full test run/);
  assert.match(describeStop(r), /^STOPPED \(test-load-flaky\):\ntest-load-flaky: `test\/loaded\.test\.js`/);
  assert.ok(log.some((m) => /test-load-flaky: `test\/loaded\.test\.js`/.test(m)));
  const rows = readLedger().filter((x) => x.card === 'T-77' && x.tier !== undefined && !x.role);
  assert.equal(rows[0].workerStatus, 'test-load-flaky', 'the attempt says nothing about the model (REQ-RUN-21)');
  assert.ok(rows[0].regated, 'a load-flaky test may pass on a second gate of the same head (REQ-RUN-34)');
});

test("REQ-RUN-75 a test-red-on-base file the card's paths cover escalates as before: the card may be its fix", () => {
  const logFile = join(tmp('keel-log-'), 'calls.jsonl');
  process.env.KEEL_FAKE_LOG = logFile;
  const { dir } = fixtureRepo({ ...BUGGY, ...RED });
  const own = parseCard('# T-77: fix red\nkind: bug\nsize: S\npaths: src/add.js, test/add.test.js, test/red.test.js\n');
  const tiers = [scripted(['good'], 'cheap'), scripted(['good'], 'strong')];
  const r = run({ repo: dir, card: own, config: config({ tiers, learnStart: false }) });
  assert.notEqual(r.stopped, 'base-red', r.failure);
  assert.ok(readFileSync(logFile, 'utf8').trim().split('\n').length > 1, 'the failed attempt escalated');
});
