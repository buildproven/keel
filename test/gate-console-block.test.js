import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { BUGGY, FIXED_SRC, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const PASSING_TEST = "import assert from 'node:assert';\nassert.ok(true);\n";
const TEST_FILES = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((f) => [`test/${f}.test.js`, PASSING_TEST]));
const ESC = String.fromCharCode(27);

// A vitest run recorded from retire-runway (BUI-2691), cut down: test/b.test.js passes but logs an expected error with a
// stack frame (a console block, REQ-GATE-101); test/c.test.js passes as a whole but shows up in a stack frame of
// test/a.test.js's FAIL block (REQ-GATE-102); test/d.test.js only logs, with no whole-file line, so only REQ-GATE-101
// keeps it out. `<dir>` becomes the checkout, as vitest prints absolute stack frames.
const VITEST_RUN = [
  ` ${ESC}[7m RUN ${ESC}[27m v3.2.4 <dir>`,
  '',
  `${ESC}[90mstderr${ESC}[2m | test/b.test.js${ESC}[2m > ${ESC}[22mRoute > JSON Parse Error Handling > rejects bad JSON${ESC}[22m${ESC}[39m`,
  'Webhook handler failed: SyntaxError: Unexpected end of JSON input',
  '    at JSON.parse (<anonymous>)',
  '    at <dir>/test/b.test.js:236:24',
  '',
  'stdout | test/d.test.js > Logger > prints a failed login',
  'Error: login failed for test/d.test.js user',
  '    at test/d.test.js:9:1',
  '',
  ` ${ESC}[32m✓${ESC}[39m test/b.test.js (22 tests) 41ms`,
  ` ${ESC}[32m✓${ESC}[39m test/c.test.js (3 tests) 5ms`,
  ' ❯ test/a.test.js (2 tests | 1 failed) 15012ms',
  '   × Slow > waits 15001ms',
  '     → Test timed out in 15000ms.',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  test/a.test.js > Slow > waits',
  'Error: Test timed out in 15000ms.',
  ' ❯ test/a.test.js:12:3',
  ' ❯ <dir>/test/c.test.js:4:10',
  '',
  ' Test Files  1 failed | 3 passed (4)',
].join('\n');

const GREEN_RUN = ' ✓ test/a.test.js (2 tests) 5ms\n Test Files  1 passed (1)';

/** A suite script that prints `out`, with `<dir>` as the checkout, and exits 1; with `green`, it passes on a fixed add(). */
const suite = (out, green = null) =>
  [
    `const red = ${green ? "(await import('node:fs')).readFileSync('src/add.js', 'utf8').includes('a - b')" : 'true'};`,
    `console.log(red ? ${JSON.stringify(out)}.replaceAll('<dir>', process.cwd()) : ${JSON.stringify(green ?? '')});`,
    'if (red) process.exitCode = 1;',
  ].join('\n');

/** The failing head test step of a chore gate whose test command prints `out`. */
function headTestStep(out) {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...TEST_FILES, 'suite.mjs': `${suite(out)}\n` });
  commit(dir, { 'notes.md': 'a change\n' });
  const config = fixtureConfig({ checks: { test: 'node suite.mjs' }, testCommand: 'node suite.mjs' });
  const r = gate({ repo: dir, base, card: parseCard('# T-1: test card\nkind: chore\nsize: S\n'), config });
  assert.equal(r.pass, false);
  return r.results.find((x) => x.name === 'test');
}

test('REQ-GATE-101 a file named only in a vitest console block is not in the failing test step files', () => {
  const step = headTestStep(VITEST_RUN);
  assert.equal(step.pass, false, JSON.stringify(step));
  assert.deepEqual(step.files, ['test/a.test.js']);
});

test('REQ-GATE-101 a red base names only the file that fails, not one named in a console block', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, ...TEST_FILES, 'suite.mjs': `${suite(VITEST_RUN, GREEN_RUN)}\n` });
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC });
  const config = fixtureConfig({ checks: { test: 'node suite.mjs' }, testCommand: 'node suite.mjs' });
  const r = gate({ repo: dir, base, card: parseCard('# T-1: test card\nkind: bug\nsize: S\n'), config });
  assert.equal(r.results.find((x) => x.name === 'test').pass, true, JSON.stringify(r.results));
  const proof = r.results.find((x) => x.name === 'red-proof');
  assert.deepEqual(proof.problems, [{ rule: 'baseline-not-green', files: ['test/a.test.js'] }]);
});

test('REQ-GATE-101 a console block ends at a blank line, so a failure after it still counts', () => {
  const out = [
    'stderr | test/b.test.js > Route > logs',
    'some output',
    '',
    ' FAIL  test/b.test.js > Route > breaks',
    ' ❯ test/b.test.js:7:1',
  ];
  assert.deepEqual(headTestStep(out.join('\n')).files, ['test/b.test.js']);
});

test('REQ-GATE-102 a file that passed as a whole stays out of files though a stack frame of another failure names it', () => {
  // test/c.test.js is in a stack frame of test/a.test.js's FAIL block, outside any console block.
  const step = headTestStep(VITEST_RUN);
  assert.ok(!step.files.includes('test/c.test.js'), JSON.stringify(step.files));
});

test('REQ-GATE-102 a whole-file pass line does not hide a file that a FAIL or × line names', () => {
  for (const mark of [' FAIL  test/e.test.js > Retry > breaks', ' × test/e.test.js > Retry > breaks']) {
    const out = [' ✓ test/e.test.js (1 test) 3ms', mark, ' ❯ test/e.test.js:4:1'].join('\n');
    assert.deepEqual(headTestStep(out).files, ['test/e.test.js'], mark);
  }
});
