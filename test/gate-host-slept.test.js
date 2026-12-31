// REQ-GATE-122: a check or test run that the machine slept 60 s or more through, and that failed, is no evidence: the
// gate runs it once more and uses only the second result; two such failures fail the stage with rule `host-slept`
// (BUI-2921: the lid shut for 43 min during a games gate, about 30 browser tests ran out of their own time limits).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate, stageLine } from '../src/gate.js';
import { BUGGY, FIXED_SRC, FIXTURE_TEST, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const chore = () => parseCard('# T-1: notes\nkind: chore\nsize: S\n');
const bug = () => parseCard('# T-80: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const stage = (r, name) => r.results.find((s) => s.name === name);

test('REQ-GATE-122 the gate proves edited tests and reports two sleeps during their base run', () => {
  const s = sleeper();
  const path = 'test/basic.test.js';
  const original = "import { test } from 'node:test';\ntest('basic', () => {});\n";
  const { dir, base } = fixtureRepo({ ...BUGGY, [path]: original });
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST, [path]: original + 'console.log(1);\n' });
  const card = bug();
  const testFilesCommand = `if grep -q 'a - b' src/add.js; then echo 61000 >> '${s.slept}'; exit 1; fi; node {files}`;
  const config = fixtureConfig({ testFilesCommand, review: true });
  const r = gate({ repo: dir, base, card, config, suspended: s.suspended });
  assert.equal(stage(r, 'test-edit-proof')?.problems[0]?.rule, 'host-slept', JSON.stringify(r.results));
});

function proofGate(s, command, testFilesCommand) {
  const { dir, base } = fixtureRepo(BUGGY);
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const config = fixtureConfig({ checks: { test: command }, testCommand: command, testFilesCommand });
  return gate({ repo: dir, base, card: bug(), config, suspended: s.suspended });
}

test('REQ-GATE-122 a base classification that sleeps twice cannot blame the head', () => {
  const s = sleeper();
  const files = `echo 61000 >> '${s.slept}'; echo {files}; exit 1`;
  const r = proofGate(s, 'echo test/basic.test.js:1; exit 1', files);
  assert.equal(stage(r, 'test').problems[0]?.rule, 'host-slept');
});

test('REQ-GATE-122 two sleeps in the targeted command stop the gate before suite fallback', () => {
  const s = sleeper();
  const files = `echo 60000 >> '${s.slept}'; echo {files}; exit 1`;
  const r = proofGate(s, `echo test/add.test.js; ${FIXTURE_TEST}`, files);
  assert.equal(stage(r, 'targeted-on-head').problems[0]?.rule, 'host-slept');
  assert.equal(stage(r, 'red-proof'), undefined);
});

test('REQ-GATE-122 a successful baseline rerun records the sleep on the red proof', () => {
  const s = sleeper();
  const command = `if ! grep -q 'a + b' src/add.js && [ ! -f '${s.slept}' ]; then echo 61000 >> '${s.slept}'; exit 1; fi; ${FIXTURE_TEST}`;
  const r = proofGate(s, command, null);
  assert.equal(stage(r, 'red-proof').suspendedMs, 61000);
  assert.equal(r.pass, true);
});

/**
 * A fake machine sleep. Each run of a command made by `step` adds one line to `runs`; a run that "slept" appends its
 * suspended ms to `slept`, and the gate's injected `suspended` counter is the sum of that file, as the watchdogs' total is.
 */
function sleeper() {
  const dir = tmp('keel-slept-');
  const runs = join(dir, 'runs');
  const slept = join(dir, 'slept');
  const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
  /** A shell command for run n (1-based): `plan[n-1]` is `{ ms, code }`; past the plan it passes without a sleep. */
  const step = (plan) => {
    const cases = plan.map(({ ms, code }, i) => `${i + 1}) ${ms ? `echo ${ms} >> '${slept}'; ` : ''}exit ${code} ;;`).join(' ');
    return `echo run >> '${runs}'; n=$(wc -l < '${runs}' | tr -d ' '); case $n in ${cases} *) exit 0 ;; esac`;
  };
  return {
    step,
    slept,
    runs: () => read(runs).length,
    suspended: () => read(slept).reduce((s, l) => s + Number(l), 0),
  };
}

function gateWith(s, command, over = {}, card = chore()) {
  const { dir, base } = fixtureRepo();
  commit(dir, { 'notes.txt': 'x\n' });
  const lines = [];
  const config = fixtureConfig({ checks: { test: command }, testCommand: command, ...over });
  const r = gate({ repo: dir, base, card, config, suspended: s.suspended, log: (m) => lines.push(m) });
  return { r, lines };
}

test('REQ-GATE-122 a failed run with 61 s suspended runs once more, and only the second result counts', () => {
  const s = sleeper();
  const { r, lines } = gateWith(s, s.step([{ ms: 61000, code: 1 }]));
  const t = stage(r, 'test');
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(t.pass, true);
  assert.equal(t.flaky, undefined, 'the slept run is no evidence, so its failure does not make the pass flaky');
  assert.equal(t.suspendedMs, 61000, 'the receipt row names the sleep');
  assert.equal(s.runs(), 2);
  assert.deepEqual(
    lines.filter((l) => /slept/.test(l)),
    ['test: the machine slept 61 s during this run; running it again'],
  );
});

test('REQ-GATE-122 two failed runs each suspended 60 s or more fail the stage with rule host-slept and no third run', () => {
  const s = sleeper();
  const { r, lines } = gateWith(
    s,
    s.step([
      { ms: 61000, code: 1 },
      { ms: 2_580_000, code: 1 },
    ]),
  );
  const t = stage(r, 'test');
  assert.equal(r.pass, false);
  assert.equal(t.pass, false);
  assert.deepEqual(
    t.problems.map((p) => p.rule),
    ['host-slept'],
  );
  assert.match(t.problems[0].detail, /slept 61 s, then 43 min/);
  assert.equal(t.suspendedMs, 61000 + 2_580_000);
  assert.equal(t.retry, undefined, 'no REQ-GATE-18 retry after a host-slept result');
  assert.equal(s.runs(), 2);
  assert.equal(lines.filter((l) => /slept/.test(l)).length, 1);
  assert.match(stageLine(t), /^FAIL test .*"rule":"host-slept"/);
});

test('REQ-GATE-122 a failed run with 59 s suspended is not run again for the sleep', () => {
  const s = sleeper();
  const { r, lines } = gateWith(s, s.step([{ ms: 59000, code: 1 }]));
  const t = stage(r, 'test');
  // Only the REQ-GATE-18 retry runs it again, so the pass is flaky and the receipt names no sleep.
  assert.equal(t.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(t.flaky, true);
  assert.equal(t.suspendedMs, undefined);
  assert.equal(s.runs(), 2);
  assert.deepEqual(
    lines.filter((l) => /slept/.test(l)),
    [],
  );
});

test('REQ-GATE-122 a run that passes with 61 s suspended is accepted and not run again', () => {
  const s = sleeper();
  const { r, lines } = gateWith(s, s.step([{ ms: 61000, code: 0 }]));
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(stage(r, 'test').flaky, undefined);
  assert.equal(s.runs(), 1);
  assert.deepEqual(
    lines.filter((l) => /slept/.test(l)),
    [],
  );
});

test('REQ-GATE-122 a slept second failure that is not suspended is the result, with the REQ-GATE-18 retry after it', () => {
  const s = sleeper();
  const { r } = gateWith(
    s,
    s.step([
      { ms: 61000, code: 1 },
      { ms: 0, code: 1 },
      { ms: 0, code: 1 },
    ]),
  );
  const t = stage(r, 'test');
  assert.equal(t.pass, false);
  assert.deepEqual(t.problems, [], 'a real failure, not host-slept');
  assert.equal(t.suspendedMs, 61000);
  assert.match(t.retry, /the retry \(REQ-GATE-18\) failed too/);
  assert.equal(s.runs(), 3);
});

test('REQ-GATE-122 a red-proof run on base that slept twice fails red-proof with host-slept, not as a red test', () => {
  const s = sleeper();
  const { dir, base } = fixtureRepo(BUGGY);
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  // On base (a - b) every test run sleeps 61 s; on head nothing sleeps. The fixture's runner prints no file names, so
  // the red proof runs the whole suite on base.
  const onBase = `if ! grep -q 'a + b' src/add.js; then echo 61000 >> '${s.slept}'; fi; `;
  const command = `${onBase}${FIXTURE_TEST}`;
  const config = fixtureConfig({ checks: { test: command }, testCommand: command });
  const lines = [];
  const r = gate({ repo: dir, base, card: bug(), config, suspended: s.suspended, log: (m) => lines.push(m) });
  const red = stage(r, 'red-proof');
  assert.equal(r.pass, false);
  assert.ok(red, JSON.stringify(r.results, null, 2));
  assert.deepEqual(
    red.problems.map((p) => p.rule),
    ['host-slept'],
  );
  assert.equal(red.suspendedMs, 122000);
  assert.deepEqual(
    lines.filter((l) => /slept/.test(l)),
    ['red-proof: the machine slept 61 s during this run; running it again'],
  );
});
