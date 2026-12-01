import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { recordGateTimes } from '../src/timing.js';
import { FIXED_SRC, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const card = () => parseCard('# T-1: test card\nkind: bug\nsize: S\n');
const PASSING = "import assert from 'node:assert';\nassert.ok(true);\n";

/**
 * Fixture commands that log each run: the whole suite writes `full` and names each file it runs; the files command
 * writes its argv as JSON, then runs each file it was given except those whose path matches `drop` (as a vitest
 * `include` silently filters a path out), naming each file it runs when `names` is set.
 */
function logged({ drop = '', names = true } = {}) {
  const log = join(tmp('keel-log-'), 'runs');
  const full = `echo full >> '${log}'; for f in test/*.js; do echo "$f"; node "$f" || exit 1; done`;
  const run = `${names ? 'echo "$f"; ' : ''}node "$f" || exit 1`;
  const each = drop ? `case "$f" in *${drop}*) ;; *) ${run};; esac` : run;
  const files = `node -e "require('fs').appendFileSync('${log}', JSON.stringify(process.argv.slice(1)) + '\\n')" -- {files}; for f in {files}; do ${each}; done`;
  const runs = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => (l === 'full' ? 'full' : JSON.parse(l)));
  return { full, files, runs };
}

const gateWith = ({ dir, base }, { full, files }) =>
  gate({ repo: dir, base, card: card(), config: fixtureConfig({ checks: { test: full }, testCommand: full, testFilesCommand: files }) });

test('REQ-GATE-78 a files command that exits 0 but names only some proof files is not trusted: the red proof runs the whole suite', () => {
  const repo = fixtureRepo();
  commit(repo.dir, { ...REGRESSION_TEST, 'test/skipme.test.js': PASSING, ...FIXED_SRC });
  const cmds = logged({ drop: 'skipme' });
  const r = gateWith(repo, cmds);
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  const row = r.results.find((x) => x.name === 'targeted-on-head');
  assert.equal(row.targeted, false, JSON.stringify(row));
  assert.deepEqual(row.skipped, ['test/skipme.test.js']);
  assert.equal(r.results.find((x) => x.name === 'red-proof').targeted, undefined);
  // the files command ran once on head; on base the baseline and the overlay ran the whole suite, never the files command
  assert.deepEqual(cmds.runs(), ['full', ['test/add.test.js', 'test/skipme.test.js'], 'full', 'full']);
});

test('REQ-GATE-78 when only the skipped proof file is red on base, the red proof still passes, because the whole suite runs it', () => {
  const repo = fixtureRepo();
  // Only the dropped file is red on base: a trusted targeted run would never run it on base either.
  commit(repo.dir, { 'test/trivial.test.js': PASSING, 'test/skipme.test.js': REGRESSION_TEST['test/add.test.js'], ...FIXED_SRC });
  const r = gateWith(repo, logged({ drop: 'skipme' }));
  assert.deepEqual(r.results.find((x) => x.name === 'targeted-on-head').skipped, ['test/skipme.test.js']);
  assert.equal(r.results.find((x) => x.name === 'red-proof').pass, true, JSON.stringify(r.results, null, 2));
});

test('REQ-GATE-78 a files command that names every proof file stays trusted, with no skipped entry', () => {
  const repo = fixtureRepo();
  commit(repo.dir, { ...REGRESSION_TEST, 'test/other.test.js': PASSING, ...FIXED_SRC });
  const cmds = logged();
  const r = gateWith(repo, cmds);
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  const row = r.results.find((x) => x.name === 'targeted-on-head');
  assert.equal(row.targeted, true, JSON.stringify(row));
  assert.equal(Object.hasOwn(row, 'skipped'), false);
  assert.equal(r.results.find((x) => x.name === 'red-proof').targeted, true);
});

test('REQ-GATE-78 a files command that names no file (node --test prints test names) stays trusted, as before', () => {
  const repo = fixtureRepo();
  commit(repo.dir, { ...REGRESSION_TEST, 'test/other.test.js': PASSING, ...FIXED_SRC });
  const r = gateWith(repo, logged({ names: false }));
  const row = r.results.find((x) => x.name === 'targeted-on-head');
  assert.equal(row.targeted, true, JSON.stringify(row));
  assert.equal(Object.hasOwn(row, 'skipped'), false);
});

test('REQ-GATE-78 a failing files command gets no skipped entry, even when its output names some proof files', () => {
  const repo = fixtureRepo();
  commit(repo.dir, { ...REGRESSION_TEST, 'test/other.test.js': PASSING, ...FIXED_SRC });
  const { full, files } = logged({ drop: 'other' });
  const r = gateWith(repo, { full, files: `${files}; exit 3` });
  const row = r.results.find((x) => x.name === 'targeted-on-head');
  assert.equal(row.targeted, false);
  assert.equal(Object.hasOwn(row, 'skipped'), false);
});

test('REQ-GATE-78 the red-proof IMPROVE line names the proof files the files command skipped', () => {
  const file = join(tmp('keel-times-'), 'gate-times.jsonl');
  const results = [
    { name: 'test', pass: true, problems: [], ms: 1000 },
    { name: 'targeted-on-head', pass: true, problems: [], targeted: false, skipped: ['tests/e2e/x.test.ts'] },
    { name: 'red-proof', pass: true, problems: [], ms: 300_000 },
  ];
  const line = recordGateTimes(file, { repo: fixtureRepo().dir, card: 'T-1', head: 'h', pass: true, results }).find((l) =>
    l.includes('red-proof'),
  );
  assert.match(line, /^IMPROVE: red-proof took 5m00s/);
  assert.match(line, /did not run tests\/e2e\/x\.test\.ts/);
  assert.doesNotMatch(line, /testFilesCommand failed on head/);
});
