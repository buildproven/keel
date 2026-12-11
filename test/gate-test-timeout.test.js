import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { loadConfig, parseCard } from '../src/config.js';
import { commandLimitSec, gate, timeoutDetail } from '../src/gate.js';
import { commit, fixtureConfig, fixtureRepo, tmp, write } from './helpers.js';

// REQ-GATE-75: the test command's awake-time limit is set per repo (testTimeoutSec), and a stage stopped at its limit
// names the limit instead of failing with no problem. On 2026-11-28 every buildproven/games gate failed its test stage
// at exactly 900 s with `problems: []`; the suite (about 15 min under two parallel gates) never failed a test.

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const chore = () => parseCard('# T-1: tidy\nkind: chore\nsize: S\n');
const loaded = (cfg) => {
  const { dir } = fixtureRepo();
  return () =>
    loadConfig(dir, commit(dir, { 'keel.json': JSON.stringify({ checks: { test: 'npm test' }, testCommand: 'npm test', ...cfg }) }));
};

test('REQ-GATE-75 testTimeoutSec defaults to 900 and loads from keel.json; a bad value is rejected at load', () => {
  assert.equal(loaded({})().testTimeoutSec, 900);
  assert.equal(loaded({ testTimeoutSec: 1500 })().testTimeoutSec, 1500);
  for (const bad of [0, -5, 1.5, '1500', null])
    assert.throws(loaded({ testTimeoutSec: bad }), /"testTimeoutSec" must be an integer ≥ 1/, String(bad));
});

test('REQ-GATE-75 only the test command gets testTimeoutSec; every other gate command keeps 900 s', () => {
  const config = fixtureConfig({ testCommand: 'npm test', testTimeoutSec: 1500, checks: { lint: 'npm run lint', test: 'npm test' } });
  assert.equal(commandLimitSec('npm test', config), 1500);
  assert.equal(commandLimitSec('npm run lint', config), 900);
  assert.equal(commandLimitSec('npm ci', config), 900);
});

test('REQ-GATE-75 a test stage stopped at its limit fails with command-timeout naming the limit and the key', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { 'notes.txt': 'x\n' });
  const config = fixtureConfig({ checks: { test: 'exec sleep 5' }, testCommand: 'exec sleep 5', testTimeoutSec: 1 });
  const r = gate({ repo: dir, base, card: chore(), config });
  assert.equal(r.pass, false);
  const test = r.results.find((x) => x.name === 'test');
  assert.equal(test.pass, false);
  assert.deepEqual(
    test.problems.map((p) => p.rule),
    ['command-timeout'],
  );
  assert.match(test.problems[0].detail, /test ran past its 1 s limit of awake time/);
  assert.match(test.problems[0].detail, /not a test failure/);
  assert.match(test.problems[0].detail, /testTimeoutSec in keel\.json/);
});

test('REQ-GATE-75 a suite slower than 900 s would be, but inside testTimeoutSec, passes', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { 'notes.txt': 'x\n' });
  // The limit is raised above what the command needs: it passes, with no timeout and no retry.
  const config = fixtureConfig({ checks: { test: 'sleep 1' }, testCommand: 'sleep 1', testTimeoutSec: 10 });
  const r = gate({ repo: dir, base, card: chore(), config });
  const test = r.results.find((x) => x.name === 'test');
  assert.equal(test.pass, true, JSON.stringify(r.results));
  assert.equal(test.flaky, undefined);
});

test('REQ-GATE-75 a non-test stage stopped at its limit says it is not a test failure and does not point at testTimeoutSec', () => {
  const d = timeoutDetail('lint', 900, false);
  assert.match(d, /lint ran past its 900 s limit of awake time and was stopped/);
  assert.match(d, /not a test failure/);
  assert.doesNotMatch(d, /testTimeoutSec/);
});

// REQ-GATE-75: test-files and held-out runs are test runs too. On 2026-12-10 games BUI-2463 lost three attempts: its
// held-out run (node scripts/test-files.mjs) was stopped at exactly 900 s although testTimeoutSec was 1800, and the gate
// read the stop as `held-out-fails-on-head` with `failing: []`.
test('REQ-GATE-75 a test-files or held-out command gets testTimeoutSec like the test command', () => {
  const config = fixtureConfig({ testCommand: 'npm test', testTimeoutSec: 1800 });
  assert.equal(commandLimitSec('node scripts/test-files.mjs a.spec.mjs', config, { test: true }), 1800);
  assert.equal(commandLimitSec('node scripts/test-files.mjs a.spec.mjs', config), 900);
  assert.equal(commandLimitSec('node scripts/test-files.mjs a.spec.mjs', fixtureConfig({ testCommand: 'npm test' }), { test: true }), 900);
});

test('REQ-GATE-75 a held-out run stopped at testTimeoutSec fails with command-timeout, not held-out-fails-on-head', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { 'notes.txt': 'x\n' });
  const held = tmp('keel-held-');
  write(held, { 'test/held.test.js': 'process.exit(0);\n' });
  const card = parseCard(`# T-1: tidy\nkind: chore\nsize: S\nheldOut: ${held}\n`);
  const config = fixtureConfig({ checks: {}, testCommand: 'true', heldOutCommand: 'exec sleep 5', testTimeoutSec: 1 });
  const r = gate({ repo: dir, base, card, config });
  const h = r.results.find((x) => x.name === 'held-out');
  assert.equal(h.pass, false, JSON.stringify(r.results));
  assert.deepEqual(
    h.problems.map((p) => p.rule),
    ['command-timeout'],
  );
  assert.match(h.problems[0].detail, /held-out ran past its 1 s limit of awake time/);
  assert.match(h.problems[0].detail, /testTimeoutSec in keel\.json/);
});
