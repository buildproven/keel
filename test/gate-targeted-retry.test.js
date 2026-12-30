import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate, repairLines } from '../src/gate.js';
import { FIXED_SRC, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const card = () => parseCard('# T-1: test card\nkind: bug\nsize: S\n');

/**
 * Fixture commands that log each run: the full suite writes `full`; the files command counts its calls and, on a call
 * that `behave(n)` does not end early, writes its argv as JSON and runs the files. `behave` gives shell code for call
 * `$n`, run before the files.
 */
function logged(behave) {
  const root = tmp('keel-retry-');
  const log = join(root, 'runs');
  const count = join(root, 'count');
  const full = `echo full >> '${log}'; for f in test/*.js; do echo "$f"; node "$f" || exit 1; done`;
  const files = [
    `n=$(cat '${count}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${count}'`,
    behave,
    `node -e "require('fs').appendFileSync('${log}', JSON.stringify(process.argv.slice(1)) + '\\n')" -- {files}`,
    `for f in {files}; do echo "$f"; node "$f" || exit 1; done`,
  ].join('; ');
  const runs = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => (l === 'full' ? 'full' : JSON.parse(l)))
      : [];
  const calls = () => Number(readFileSync(count, 'utf8').trim());
  return { full, files, runs, calls };
}

function run(behave) {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC });
  const l = logged(behave);
  const r = gate({
    repo: dir,
    base,
    card: card(),
    config: fixtureConfig({ checks: { test: l.full }, testCommand: l.full, testFilesCommand: l.files }),
  });
  return { r, ...l, row: r.results.find((x) => x.name === 'targeted-on-head') };
}

test('REQ-GATE-121 a files command that fails once and then passes on head gives a targeted red proof with flaky: true', () => {
  const { r, runs, calls, row } = run('if [ $n -eq 1 ]; then echo "not ok 1 - add"; exit 1; fi');
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(row.targeted, true);
  assert.equal(row.flaky, true);
  assert.match(row.output, /not ok 1 - add/); // the first run's failure is kept as evidence
  const proof = r.results.find((x) => x.name === 'red-proof');
  assert.equal(proof.targeted, true);
  // full suite on head (check); the files command twice on head (one failed before it logged) and twice on base: the
  // overlay failed two times in a row. The whole suite never ran on base.
  assert.deepEqual(runs(), ['full', ['test/add.test.js'], ['test/add.test.js'], ['test/add.test.js']]);
  assert.equal(calls(), 4);
});

test('REQ-GATE-121 a files command that fails twice on head runs the whole suite on base', () => {
  const { r, runs, calls, row } = run('exit 1');
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(row.targeted, false);
  assert.equal(row.flaky, undefined);
  assert.equal(calls(), 2);
  // full suite on head (check), then on base: the baseline and the overlay.
  assert.deepEqual(runs(), ['full', 'full', 'full']);
});

test('REQ-GATE-121 after a second run on head, an overlay that fails once and then passes on base does not pass the red proof', () => {
  // Calls 1-2 are on head (fail, pass), 3 is the first overlay on base (the new test fails there), 4 passes.
  const { r, calls, row } = run('if [ $n -eq 1 ]; then exit 1; fi; if [ $n -eq 4 ]; then exit 0; fi');
  assert.equal(r.pass, false);
  assert.equal(row.flaky, true);
  assert.equal(calls(), 4);
  const proof = r.results.find((x) => x.name === 'red-proof');
  assert.equal(proof.pass, false);
  assert.deepEqual(
    proof.problems.map((p) => [p.rule, p.flaky]),
    [['test-passes-on-base', true]],
  );
  assert.match(repairLines(proof, 'main')[0], /flaky/);
});

test('REQ-GATE-121 a files command that cannot start on head (exit 127) gets no second run', () => {
  const { r, calls, row } = run('if [ $n -eq 1 ]; then exit 127; fi');
  assert.equal(row.targeted, false);
  assert.equal(row.flaky, undefined);
  assert.equal(calls(), 1);
  assert.equal(r.results.find((x) => x.name === 'red-proof').pass, true, JSON.stringify(r.results, null, 2));
});

test('REQ-GATE-121 a files command that passes on its first run on head needs one failing overlay on base', () => {
  const { r, calls, row } = run(':');
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(row.flaky, undefined);
  assert.equal(calls(), 2);
});
