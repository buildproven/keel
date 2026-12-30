// REQ-REPORT-12: `keel report --recur` says, per prevention card (REQ-LED-23), whether its class fell after the merge.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { escapedDefects } from '../src/escaped.js';
import { formatPreventions, preventions } from '../src/recur.js';
import { fixtureRepo, g, tmp } from './helpers.js';

const KEEL = fileURLToPath(new URL('../bin/keel.js', import.meta.url));
const DAY = 86400000;
const NOW = new Date('2026-12-30T12:00:00Z');
const at = (d, now = NOW) => new Date(now.getTime() - d * DAY).toISOString();
const day = (iso) => iso.slice(0, 10);
let n = 0;
const sha = () => (n++).toString(16).padStart(40, '0');

/** A gate receipt whose test stage passed only on the REQ-GATE-18 retry: class `test flaky` (REQ-REPORT-10). */
const flaky = (when, card = `C${n}`) => ({
  version: 3,
  card,
  head: sha(),
  pass: true,
  at: when,
  results: [{ name: 'test', pass: true, problems: [], flaky: true }],
});
/** `count` flaky receipts spread over days `from`..`to` ago. */
const flakies = (count, from, to, now = NOW) =>
  Array.from({ length: count }, (_, i) => flaky(at(from + ((to - from) * i) / Math.max(1, count - 1), now)));

/** An accepted `keel run` row of a prevention card (REQ-LED-23). */
const prevention = (card, extra = {}, now = NOW) => ({
  at: at(25, now),
  card,
  repo: '/no/such/repo',
  run: `run-${card}`,
  attemptPass: true,
  head: sha(),
  base: sha(),
  prevents: 'test flaky',
  ...extra,
});

const noGit = () => new Map();

test('REQ-REPORT-12 a class that fell after its prevention merged is "worked": 6 -> 2', () => {
  const rows = [prevention('BUI-1', { merge: { at: at(20) } })];
  const receipts = [...flakies(6, 21, 33), ...flakies(2, 8, 18), ...flakies(4, 40, 50)]; // the last 4 are in neither window
  const out = preventions({ rows, receipts, now: NOW, gitMerges: noGit });
  assert.deepEqual(out, [{ class: 'test flaky', card: 'BUI-1', merged: day(at(20)), before: 6, after: 2, verdict: 'worked' }]);
  assert.equal(formatPreventions(out), `Preventions:\n  test flaky: BUI-1 merged ${day(at(20))}: 6 -> 2 worked`);
});

test('REQ-REPORT-12 a class that did not fall is "did not work": 3 -> 5', () => {
  const rows = [prevention('BUI-2', { merge: { at: at(20) } })];
  const receipts = [...flakies(3, 21, 33), ...flakies(5, 8, 18)];
  const [p] = preventions({ rows, receipts, now: NOW, gitMerges: noGit });
  assert.equal(p.verdict, 'did not work');
  assert.match(formatPreventions([p]), /test flaky: BUI-2 merged \d{4}-\d{2}-\d{2}: 3 -> 5 did not work$/m);
  // the same count after as before did not work either; no gate in both windows is no data
  const same = preventions({ rows, receipts: [...flakies(3, 21, 33), ...flakies(3, 8, 18)], now: NOW, gitMerges: noGit });
  assert.equal(same[0].verdict, 'did not work');
  assert.equal(preventions({ rows, receipts: [], now: NOW, gitMerges: noGit })[0].verdict, 'no data');
  // a class with no gate before that rose after did not work
  assert.equal(preventions({ rows, receipts: flakies(2, 8, 18), now: NOW, gitMerges: noGit })[0].verdict, 'did not work');
});

test('REQ-REPORT-12 a merge less than 14 days old is "too new (<d> days)"', () => {
  const rows = [prevention('BUI-3', { merge: { at: at(5) } })];
  const [p] = preventions({ rows, receipts: [...flakies(4, 6, 15), flaky(at(2))], now: NOW, gitMerges: noGit });
  assert.deepEqual(p, { class: 'test flaky', card: 'BUI-3', merged: day(at(5)), before: 4, after: 1, verdict: 'too new (5 days)' });
  assert.match(formatPreventions([p]), /: 4 -> 1 too new \(5 days\)$/m);
});

test('REQ-REPORT-12 a card not merged gives no line, and no prevents row prints "Preventions: none recorded"', () => {
  const rows = [
    prevention('BUI-4'),
    { at: at(20), card: 'BUI-5', attemptPass: true, head: sha(), outcome: 'done' },
    { at: at(20), card: 7, prevents: 'test flaky', merge: { at: at(20) } }, // a malformed row names no card
  ];
  assert.deepEqual(preventions({ rows, receipts: flakies(3, 21, 30), now: NOW, gitMerges: noGit }), []);
  assert.equal(formatPreventions([]), 'Preventions: none recorded');
});

test("REQ-REPORT-12 the merge date is merge.at, else the card's done outcome, else the merge git finds; one line per card", () => {
  const rows = [
    prevention('BUI-6', { merge: { at: at(20) } }),
    prevention('BUI-6', { merge: { at: at(20) }, role: 'fix-findings' }), // one card, many rows: one line
    prevention('BUI-7'),
    { at: at(18), card: 'BUI-7', outcome: 'done' }, // the done outcome of the card's refine or poll row
    prevention('BUI-8', { outcome: 'done', at: at(16), merge: { at: 'not a date' } }),
    prevention('BUI-9', { prevents: 'lint' }),
  ];
  const gitMerges = (rs) => {
    assert.deepEqual(
      rs.map((r) => r.card),
      ['BUI-9'],
      'git is asked only for cards the rows date no merge for',
    );
    return new Map([['BUI-9', at(15)]]);
  };
  const out = preventions({ rows, receipts: [], now: NOW, gitMerges });
  assert.deepEqual(
    out.map((p) => [p.card, p.class, p.merged]),
    [
      ['BUI-6', 'test flaky', day(at(20))],
      ['BUI-7', 'test flaky', day(at(18))],
      ['BUI-8', 'test flaky', day(at(16))],
      ['BUI-9', 'lint', day(at(15))],
    ],
  );
});

test('REQ-REPORT-12 a merged train counts each member that names a class; another train outcome does not', () => {
  const trains = [
    { at: at(20), train: 't-1', outcome: 'merged', members: ['keel/BUI-10', { branch: 'keel/BUI-11', prevents: 'test flaky' }] },
    { at: at(19), train: 't-2', outcome: 'blocked', members: [{ branch: 'keel/BUI-12', prevents: 'test flaky' }] },
    { at: at(19), train: 't-3', outcome: 'merged', members: [{ branch: 'fix-x', prevents: 'lint' }] },
  ];
  const out = preventions({ rows: [], receipts: [...flakies(3, 21, 30), flaky(at(10))], trains, now: NOW, gitMerges: noGit });
  assert.deepEqual(out, [
    { class: 'test flaky', card: 'BUI-11', merged: day(at(20)), before: 3, after: 1, verdict: 'worked' },
    { class: 'lint', card: 'fix-x', merged: day(at(19)), before: 0, after: 0, verdict: 'no data' },
  ]);
  // A card's own row dates come first; the train dates a card whose rows have no merge.
  const rows = [prevention('BUI-11')];
  assert.equal(
    preventions({ rows, receipts: [], trains, now: NOW, gitMerges: noGit }).find((p) => p.card === 'BUI-11').merged,
    day(at(20)),
  );
});

// ---- keel report --recur -----------------------------------------------------------------------------------------------

let state;
beforeEach(() => {
  state = tmp('keel-state-');
  mkdirSync(join(state, 'receipts'), { recursive: true });
});
const writeState = ({ rows = [], receipts = [], trains = {} }) => {
  writeFileSync(join(state, 'ledger.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  receipts.forEach((r, i) => writeFileSync(join(state, 'receipts', `${r.card}-${r.head}-${i}.json`), JSON.stringify(r)));
  for (const [dir, rs] of Object.entries(trains)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'results.jsonl'), rs.map((r) => `${JSON.stringify(r)}\n`).join(''));
  }
};
const keel = (args, env = {}) => {
  const e = { ...process.env, KEEL_STATE_DIR: state, ...env };
  delete e.KEEL_POLLERS_HOST;
  return spawnSync('node', [KEEL, ...args], { encoding: 'utf8', env: e });
};

test('REQ-REPORT-12 keel report --recur ends with the Preventions section', () => {
  const now = new Date();
  writeState({
    rows: [prevention('BUI-20', { merge: { at: at(20, now) } }, now), prevention('BUI-21', { merge: { at: at(5, now) } }, now)],
    receipts: [...flakies(6, 21, 33, now), ...flakies(2, 8, 18, now)],
  });
  const r = keel(['report', '--recur']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trimEnd().split('\n');
  const start = lines.indexOf('Preventions:');
  assert.ok(start > lines.findIndex((l) => l.startsWith('Recurring failures')), r.stdout);
  assert.deepEqual(lines.slice(start), [
    'Preventions:',
    `  test flaky: BUI-20 merged ${day(at(20, now))}: 6 -> 2 worked`,
    `  test flaky: BUI-21 merged ${day(at(5, now))}: 2 -> 0 too new (5 days)`,
  ]);
});

test('REQ-REPORT-12 keel report --recur with no prevents row prints "Preventions: none recorded"', () => {
  writeState({ rows: [{ at: new Date().toISOString(), card: 'X', attemptPass: true, head: sha() }] });
  const r = keel(['report', '--recur']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\nPreventions: none recorded\n$/);
  assert.doesNotMatch(keel(['report']).stdout, /Preventions/, 'only --recur prints it');
});

test('REQ-REPORT-12 keel report --recur --json prints one JSON object with the preventions array', () => {
  const now = new Date();
  writeState({
    rows: [prevention('BUI-22', { merge: { at: at(20, now) } }, now)],
    receipts: [...flakies(3, 21, 33, now), ...flakies(5, 8, 18, now)],
  });
  const r = keel(['report', '--recur', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.preventions, [
    { class: 'test flaky', card: 'BUI-22', merged: day(at(20, now)), before: 3, after: 5, verdict: 'did not work' },
  ]);
  assert.ok(Array.isArray(out.recurring));
  writeState({ rows: [{ at: now.toISOString(), card: 'X' }] });
  assert.deepEqual(JSON.parse(keel(['report', '--recur', '--json']).stdout).preventions, []);
  const bad = keel(['report', '--json']);
  assert.equal(bad.status, 2, 'report --json needs --recur');
  assert.match(bad.stderr, /--json needs --recur/);
  const mixed = keel(['report', '--recur', '--json', '--dora']);
  assert.equal(mixed.status, 2, 'report --json prints only the --recur lists');
  assert.match(mixed.stderr, /--json prints only the --recur lists/);
});

test('REQ-REPORT-12 the merge git finds for a card dates it; a gone repo or a non-git dir is no merge and no error', () => {
  const now = new Date();
  const { dir } = fixtureRepo();
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  g(dir, 'add', '-A');
  const date = at(20, now);
  spawnSync('git', ['commit', '-q', '-m', 'feat: stop the flaky test (BUI-30)'], {
    cwd: dir,
    env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
  });
  const notGit = tmp('keel-not-git-');
  writeState({
    rows: [
      prevention('BUI-30', { repo: dir, at: at(22, now) }, now),
      prevention('BUI-31', { repo: '/no/such/repo' }, now),
      prevention('BUI-32', { repo: notGit }, now),
      prevention('BUI-33', { repo: notGit, merge: { at: at(16, now) } }, now),
    ],
    receipts: [...flakies(2, 21, 30, now), flaky(at(10, now))],
  });
  const r = keel(['report', '--recur', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    JSON.parse(r.stdout).preventions.map((p) => [p.card, p.merged]),
    [
      ['BUI-30', day(date)],
      ['BUI-33', day(at(16, now))],
    ],
  );
});

test('REQ-REPORT-12 only trains in the state dir the report reads count, never SHIP_STATE_DIR elsewhere', () => {
  const now = new Date();
  const other = tmp('keel-other-ship-');
  const train = (card) => [
    { at: at(20, now), train: 't', outcome: 'merged', members: [{ branch: `keel/${card}`, prevents: 'test flaky' }] },
  ];
  writeState({ trains: { [join(state, 'ship', 'repo-a')]: train('BUI-40'), [join(other, 'repo-a')]: train('BUI-41') } });
  const r = keel(['report', '--recur', '--json'], { SHIP_STATE_DIR: other });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    JSON.parse(r.stdout).preventions.map((p) => p.card),
    ['BUI-40'],
  );
});

test('REQ-REPORT-12 escapedDefects sends its skipped-receipts line to the given sink, stdout by default', () => {
  const { dir } = fixtureRepo();
  const row = { at: at(3), card: 'card-gone', repo: dir, run: 'r', attemptPass: true, head: sha(), base: sha() };
  const lines = [];
  const sink = { write: (s) => lines.push(s) };
  const { unreadable } = escapedDefects([row], { out: sink });
  assert.equal(unreadable, 1);
  assert.deepEqual(lines, ['skipped 1 receipts whose commits git no longer has\n']);
  const escaped = fileURLToPath(new URL('../src/escaped.js', import.meta.url));
  const script = `import { escapedDefects } from ${JSON.stringify(escaped)}; escapedDefects([${JSON.stringify(row)}]);`;
  const byDefault = spawnSync('node', ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, KEEL_STATE_DIR: state },
  });
  assert.equal(byDefault.status, 0, byDefault.stderr);
  assert.equal(byDefault.stdout, 'skipped 1 receipts whose commits git no longer has\n', 'the other callers still print it to stdout');
  // keel report --recur --json keeps stdout JSON: the line goes to stderr
  writeState({
    rows: [
      { ...row, card: 'card-gone-2', run: 'r2', prevents: 'test flaky' },
      { ...row, card: 'card-gone-3', run: 'r3', head: sha(), prevents: 'lint' },
    ],
  });
  const r = keel(['report', '--recur', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).preventions, []);
  assert.match(r.stderr, /skipped 2 receipts whose commits git no longer has/);
  const text = keel(['report', '--recur']);
  assert.doesNotMatch(text.stdout, /skipped/);
  assert.match(text.stderr, /skipped 2 receipts/);
});
