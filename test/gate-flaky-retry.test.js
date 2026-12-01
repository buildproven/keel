import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate, stageLine } from '../src/gate.js';
import { formatRecurring, recurring } from '../src/recur.js';
import { BUGGY, FIXED_SRC, FIXTURE_TEST, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const card = parseCard('# T-80: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const FILES = 'for f in {files}; do node "$f" || exit 1; done';
// A test file no card here touches that fails only in the whole suite: the full command sets KEEL_FULL under load.
const LOADED = { 'test/loaded.test.js': "import assert from 'node:assert';\nassert.ok(!process.env.KEEL_FULL, 'fails under load');\n" };
// A test file that fails on base and on head.
const RED = { 'test/red.test.js': "import assert from 'node:assert';\nassert.ok(false, 'red everywhere');\n" };

/**
 * The full test command: it logs each run on head (the fixed add) or base to `log`, and runs the suite under load
 * (KEEL_FULL) for the first `loaded` head runs. REQ-GATE-18 already runs a failed command twice, so with `loaded: 2`
 * only a third full run on head passes.
 */
function suite(loaded) {
  const log = join(tmp('keel-runs-'), 'runs');
  const command =
    `if grep -q 'a + b' src/add.js; then echo head >> '${log}'; else echo base >> '${log}'; fi; ` +
    `if [ "$(grep -c head '${log}')" -le ${loaded} ]; then export KEEL_FULL=1; fi; ${FIXTURE_TEST}`;
  const headRuns = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter((l) => l === 'head').length
      : 0;
  return { command, headRuns };
}
const config = (command, over = {}) => fixtureConfig({ checks: { test: command }, testCommand: command, testFilesCommand: FILES, ...over });
const stage = (r, name = 'test') => r.results.find((s) => s.name === name);

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

test('REQ-GATE-80 a test-load-flaky failure runs the full test command once more on head, and a green run passes the stage', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...LOADED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const { command, headRuns } = suite(2);
  const r = gate({ repo: dir, base, card, config: config(command) });
  const s = stage(r);
  assert.equal(s.pass, true, JSON.stringify(r.results, null, 2));
  assert.deepEqual(s.problems, []);
  assert.deepEqual(s.flakyRetry, { files: ['test/loaded.test.js'] });
  assert.equal(s.files, undefined, 'a passed stage names no failing files; flakyRetry keeps them');
  assert.match(s.output, /fails under load/, 'the first run output stays in the receipt');
  assert.equal(headRuns(), 3, 'the REQ-GATE-18 run and retry, then one REQ-GATE-80 run');
  assert.match(stageLine(s), /^PASS test \(load-flaky-retried: test\/loaded\.test\.js failed in the full run/);
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
});

test('REQ-GATE-80 when the extra full run fails too, the stage fails as before and the command is not run again', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...LOADED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const { command, headRuns } = suite(99);
  const r = gate({ repo: dir, base, card, config: config(command) });
  const s = stage(r);
  assert.equal(s.pass, false);
  assert.deepEqual(s.files, ['test/loaded.test.js']);
  assert.deepEqual(s.problems, [{ rule: 'test-load-flaky', files: ['test/loaded.test.js'] }]);
  assert.equal(s.flakyRetry, undefined);
  assert.equal(headRuns(), 3, 'one REQ-GATE-80 run at most');
  assert.equal(r.pass, false);
});

test('REQ-GATE-80 after a green extra run the checks that follow the test check still run', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...LOADED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const { command } = suite(2);
  const r = gate({ repo: dir, base, card, config: config(command, { checks: { test: command, lint: 'echo lint-broken; exit 1' } }) });
  assert.equal(stage(r).pass, true, JSON.stringify(r.results, null, 2));
  const lint = stage(r, 'lint');
  assert.ok(lint, 'the lint check ran after the retried test check');
  assert.equal(lint.pass, false);
  assert.equal(r.pass, false);
});

test('REQ-GATE-80 the extra run rebuilds outputs that the fresh retry checkout removed', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...LOADED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const { command, headRuns } = suite(2);
  const build = 'mkdir -p dist; echo ready > dist/built';
  const needsBuild = `test -f dist/built && ${command}`;
  const r = gate({
    repo: dir,
    base,
    card,
    config: config(needsBuild, {
      checks: { build, test: needsBuild, e2e: 'test -f dist/built' },
    }),
  });
  assert.equal(stage(r, 'test').pass, true, JSON.stringify(r.results, null, 2));
  assert.deepEqual(stage(r, 'test').flakyRetry, { files: ['test/loaded.test.js'] });
  assert.equal(stage(r, 'e2e').pass, true, 'later checks see the rebuilt output in the retry checkout');
  assert.equal(headRuns(), 3, 'the extra full test command still runs only once');
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
});

test('REQ-GATE-80 a prerequisite that cannot rebuild leaves the original test-load-flaky failure', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...LOADED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const { command, headRuns } = suite(2);
  const buildLog = join(tmp('keel-builds-'), 'runs');
  const build = `echo run >> '${buildLog}'; test "$(wc -l < '${buildLog}')" -eq 1 && mkdir -p dist && echo ready > dist/built`;
  const needsBuild = `test -f dist/built && ${command}`;
  const r = gate({ repo: dir, base, card, config: config(needsBuild, { checks: { build, test: needsBuild } }) });
  const s = stage(r, 'test');
  assert.equal(s.pass, false, JSON.stringify(r.results, null, 2));
  assert.deepEqual(s.problems, [{ rule: 'test-load-flaky', files: ['test/loaded.test.js'] }]);
  assert.equal(s.flakyRetry, undefined);
  assert.equal(headRuns(), 2, 'a failed prerequisite prevents the extra full test run');
  assert.equal(r.pass, false);
});

test('REQ-GATE-80 the regression-on-head stage is retried too, and its own rule goes with the pass', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...LOADED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const { command, headRuns } = suite(2);
  const r = gate({ repo: dir, base, card, config: config(command, { checks: {} }) });
  const s = stage(r, 'regression-on-head');
  assert.equal(s.pass, true, JSON.stringify(r.results, null, 2));
  assert.deepEqual(s.problems, []);
  assert.deepEqual(s.flakyRetry, { files: ['test/loaded.test.js'] });
  assert.ok(stage(r, 'targeted-on-head'), 'the stages after regression-on-head still run');
  assert.equal(headRuns(), 3);
});

test('REQ-GATE-81 a test-red-on-base failure is not run again', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...RED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const { command, headRuns } = suite(0);
  const r = gate({ repo: dir, base, card, config: config(command) });
  const s = stage(r);
  assert.equal(s.pass, false);
  assert.deepEqual(s.problems, [{ rule: 'test-red-on-base', files: ['test/red.test.js'] }]);
  assert.equal(s.flakyRetry, undefined);
  assert.equal(headRuns(), 2, 'only the REQ-GATE-18 run and retry');
});

test('REQ-GATE-81 a load-flaky test step is not run again when another head step failed too (integrity)', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...LOADED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const { command, headRuns } = suite(2);
  const mutating = `echo '// changed by the suite' >> src/add.js; ${command}`;
  const r = gate({ repo: dir, base, card, config: config(mutating) });
  const s = stage(r);
  assert.equal(s.pass, false, JSON.stringify(r.results, null, 2));
  assert.deepEqual(s.problems, [{ rule: 'test-load-flaky', files: ['test/loaded.test.js'] }]);
  assert.equal(s.flakyRetry, undefined);
  assert.equal(stage(r, 'integrity').pass, false);
  assert.equal(headRuns(), 2, 'only the REQ-GATE-18 run and retry');
});

test('REQ-GATE-81 a failure in a test file the card changes is not run again, though the next full run would pass', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...LOADED });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST, 'test/loaded.test.js': `${LOADED['test/loaded.test.js']}// touched\n` });
  const { command, headRuns } = suite(2);
  const own = parseCard(
    '# T-80: fix add\nkind: bug\nsize: S\nallowEdits: test/loaded.test.js\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n',
  );
  const r = gate({ repo: dir, base, card: own, config: config(command) });
  const s = stage(r);
  assert.equal(s.pass, false, JSON.stringify(r.results, null, 2));
  assert.deepEqual(s.files, ['test/loaded.test.js']);
  assert.deepEqual(s.problems, []);
  assert.equal(s.flakyRetry, undefined);
  assert.equal(headRuns(), 2, 'only the REQ-GATE-18 run and retry');
});

test('REQ-REPORT-9 keel report --recur lists receipts with flakyRetry as test load-flaky-retried, not under test', () => {
  const at = '2026-11-30T00:00:00.000Z';
  const retried = (id, pass = true, more = []) => ({
    card: id,
    pass,
    at,
    results: [{ name: 'test', pass: true, problems: [], flakyRetry: { files: ['test/x.test.js'] } }, ...more],
  });
  const lint = { name: 'lint', pass: false, problems: [] };
  const receipts = [retried('A'), retried('B'), retried('C', false, [lint]), retried('A', false, [lint]), retried('B', false, [lint])];
  const rows = recurring(receipts, { now: new Date('2026-12-01T00:00:00Z') });
  assert.deepEqual(
    rows.map((c) => [c.cls, c.gates, c.cards]),
    [
      ['test load-flaky-retried', 5, 3],
      ['lint', 3, 3],
    ],
  );
  const text = formatRecurring(rows, 14);
  assert.match(text, /^ {2}test load-flaky-retried: 5 gates, 3 cards \(previous 14 days: 0\)$/m);
  assert.doesNotMatch(text, /^ {2}test:/m);
});
