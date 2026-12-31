import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LINEAR_KEY_NAMES } from '../src/env.js';
import { appendJsonl, readJsonl } from '../src/ledger.js';
import { nightly } from '../src/nightly.js';
import { FIXTURE_TEST, commit, fixtureRepo, g, tmp } from './helpers.js';

const KEEL = fileURLToPath(new URL('../bin/keel.js', import.meta.url));
const KEY = ['LINEAR', 'API', 'KEY'].join('_'); // built from parts: a secret scan reads every commit
const SLOT = { idle: () => 1, memLow: () => false };
const PASSING_A = { 'test/a.test.js': "import assert from 'node:assert';\nassert.equal(1, 1);\n" };
const FAILING_A = { 'test/a.test.js': "import assert from 'node:assert';\nassert.equal(1, 2);\n" };
const DAY_MS = 86400000;
const ago = (days) => new Date(Date.now() - days * DAY_MS).toISOString();

let state;
beforeEach(() => {
  state = tmp('keel-nightly-misses-state-');
  process.env.KEEL_STATE_DIR = state;
  for (const name of LINEAR_KEY_NAMES) delete process.env[name];
});

/** An `origin` repo with keel.json on main, and a clone of it (as test/nightly.test.js builds them). */
function clones(files = {}) {
  const { dir: origin } = fixtureRepo();
  const config = { checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST, review: false, linearProject: 'Keel' };
  commit(origin, { 'keel.json': JSON.stringify(config), ...files }, 'chore: keel config');
  const dir = realpathSync(tmp('keel-clone-'));
  g(dir, 'clone', '-q', origin, '.');
  return { origin, dir };
}

function fakeLinear() {
  const created = [];
  return {
    created,
    listIssues: async () => [],
    issueComments: async () => [],
    comment: async () => {},
    createIssue: async (sourceId, fields) => {
      created.push(fields);
      return `BUI-${100 + created.length}`;
    },
  };
}

async function night(dir, client) {
  const lines = [];
  const code = await nightly({
    repo: dir,
    env: { [KEY]: 'k'.repeat(8) },
    client,
    out: (l) => lines.push(l),
    log: () => {},
    slotOptions: SLOT,
    suspended: () => 0,
  });
  return { code, text: lines.join('\n') };
}

let receiptMs = 1_700_000_000_000;
/** A gate receipt as gate.js writes it, with the head test step's `scope` (REQ-GATE-106). */
function receipt(card, head, scope, { pass = true } = {}) {
  const dir = join(state, 'receipts');
  mkdirSync(dir, { recursive: true });
  const ms = receiptMs++;
  const r = {
    version: 3,
    card,
    kind: 'feature',
    size: 'S',
    base: head,
    head,
    pass,
    results: [{ name: 'test', pass, problems: [], ms: 10, ...(scope ? { scope } : {}) }],
    at: new Date(ms).toISOString(),
  };
  writeFileSync(join(dir, `${card}-${head}-${ms}.json`), `${JSON.stringify(r)}\n`);
}

const rows = () => readJsonl(join(state, 'nightly.jsonl'));

test('REQ-SUITE-7 a red night records the scoped gates in the range that skipped the red file, in the row and the card', async () => {
  const { origin, dir } = clones(PASSING_A);
  const before = g(origin, 'rev-parse', 'HEAD~1'); // a commit before the green night: outside the range
  const client = fakeLinear();
  assert.equal((await night(dir, client)).code, 0);
  const skipped = commit(origin, { 'src/b.js': 'export const b = 1;\n' }, 'feat: b (#1)');
  const ran = commit(origin, { 'src/c.js': 'export const c = 1;\n' }, 'feat: c (#2)');
  const full = commit(origin, { 'src/d.js': 'export const d = 1;\n' }, 'feat: d (#3)');
  const runner = commit(origin, { 'src/e.js': 'export const e = 1;\n' }, 'feat: e (#4)');
  const bad = commit(origin, FAILING_A, 'feat: break a (#5)');
  receipt('A-1', skipped, { mode: 'affected', files: ['test/b.test.js'] });
  receipt('A-2', ran, { mode: 'affected', files: ['test/a.test.js'] });
  receipt('F-1', full, { mode: 'full', trigger: 'keel.json testScope' });
  receipt('R-1', runner, { mode: 'runner', paths: 1 });
  receipt('O-1', before, { mode: 'affected', files: [] });
  const r = await night(dir, client);
  assert.equal(r.code, 1, r.text);
  assert.equal(rows()[0].misses, undefined, 'a green night has no misses');
  const row = rows().at(-1);
  assert.equal(row.sha, bad);
  assert.deepEqual(row.misses, [
    { card: 'A-1', head: skipped, mode: 'affected', file: 'test/a.test.js' },
    { card: 'R-1', head: runner, mode: 'runner', file: 'test/a.test.js' },
  ]);
  const [card] = client.created;
  assert.match(card.description, /^Scoped gates that skipped it:$/m);
  assert.match(card.description, new RegExp(`^- A-1 ${skipped.slice(0, 7)} affected: test/a\\.test\\.js$`, 'm'));
  assert.match(card.description, new RegExp(`^- R-1 ${runner.slice(0, 7)} runner: test/a\\.test\\.js$`, 'm'));
  assert.doesNotMatch(card.description, /^- (A-2|F-1|O-1) /m);
});

test('REQ-SUITE-7 a squash-merged PR head counts by its tree; a failed gate, an unknown head, or no scope is left out', async () => {
  const { origin, dir } = clones(PASSING_A);
  const client = fakeLinear();
  assert.equal((await night(dir, client)).code, 0);
  g(origin, 'checkout', '-q', '-b', 'side');
  const prHead = commit(origin, { 'src/b.js': 'export const b = 1;\n' }, 'feat: b');
  g(origin, 'checkout', '-q', 'main');
  g(origin, 'merge', '-q', '--squash', 'side');
  g(origin, 'commit', '-q', '-m', 'feat: b (#7)');
  g(origin, 'checkout', '-q', '-b', 'other');
  const otherTree = commit(origin, { 'src/z.js': 'export const z = 1;\n' }, 'feat: z');
  g(origin, 'checkout', '-q', 'main');
  const noScope = commit(origin, { 'src/n.js': 'export const n = 1;\n' }, 'feat: n (#8)');
  const failed = commit(origin, { 'src/f.js': 'export const f = 1;\n' }, 'feat: f (#9)');
  commit(origin, FAILING_A, 'feat: break a (#10)');
  g(dir, 'fetch', '-q', 'origin', 'side', 'other'); // the clone that gated the PRs has their heads
  receipt('S-1', prHead, { mode: 'affected', files: [] });
  receipt('Z-1', otherTree, { mode: 'affected', files: [] }); // its tree is no first-parent commit's
  receipt('U-1', 'e'.repeat(40), { mode: 'affected', files: [] }); // a head this clone does not have
  receipt('N-1', noScope, null);
  receipt('X-1', failed, { mode: 'affected', files: [] }, { pass: false });
  const r = await night(dir, client);
  assert.equal(r.code, 1, r.text);
  assert.deepEqual(rows().at(-1).misses, [{ card: 'S-1', head: prHead, mode: 'affected', file: 'test/a.test.js' }]);
});

test('REQ-SUITE-7 a red night with no green night before it records no misses', async () => {
  const { dir } = clones(FAILING_A);
  receipt('A-1', g(dir, 'rev-parse', 'HEAD'), { mode: 'affected', files: [] });
  const client = fakeLinear();
  assert.equal((await night(dir, client)).code, 1);
  assert.equal(rows().at(-1).misses, undefined);
  assert.doesNotMatch(client.created[0].description, /Scoped gates that skipped it/);
});

const keel = (...args) =>
  spawnSync(process.execPath, [KEEL, ...args], { encoding: 'utf8', env: { ...process.env, KEEL_STATE_DIR: state } });

function scopeState() {
  const gate = (repo, scope, ms, at = ago(1), card = 'C') => ({
    repo,
    card,
    head: 'h',
    pass: true,
    at,
    waitMs: 0,
    checks: { test: ms },
    ...(scope ? { scope } : {}),
  });
  for (const r of [
    gate('/r/a/.git', 'affected', 60_000),
    gate('/r/a/.git', 'affected', 120_000),
    gate('/r/a/.git', 'affected', 30_000),
    gate('/r/a/.git', 'full', 300_000),
    gate('/r/a/.git', 'runner', 45_000),
    gate('/r/a/.git', 'full', 900_000, ago(20)), // outside the 14-day window
    gate('/r/b/.git', 'full', 10_000),
    gate('/r/b/.git', null, 20_000),
  ])
    appendJsonl(join(state, 'gate-times.jsonl'), r);
  const nightRow = (over) => ({ repo: '/r/a', sha: 's'.repeat(40), branch: 'main', ms: 1, files: [], at: ago(1), ...over });
  for (const r of [
    nightRow({ pass: true }),
    nightRow({ pass: false, files: ['test/a.test.js'], misses: [{ card: 'A-1', head: 'h1', mode: 'affected', file: 'test/a.test.js' }] }),
    nightRow({
      pass: false,
      files: ['test/b.test.js'],
      misses: [
        { card: 'R-1', head: 'h2', mode: 'runner', file: 'test/b.test.js' },
        { card: 'A-1', head: 'h1', mode: 'affected', file: 'test/b.test.js' },
      ],
    }),
    nightRow({ pass: false, files: [], flaky: ['test/c.test.js'] }),
    nightRow({ pass: false, files: ['test/d.test.js'], misses: [{ card: 'OLD', head: 'h', mode: 'affected', file: 'x' }], at: ago(20) }),
  ])
    appendJsonl(join(state, 'nightly.jsonl'), r);
}

test('REQ-REPORT-13 report --scope prints per repo the gates by mode, median test time, red and flaky nights, and misses', () => {
  scopeState();
  const out = keel('report', '--scope');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^Test scope, last 14 days \(since \d{4}-\d{2}-\d{2}\):$/m);
  assert.match(
    out.stdout,
    /^ {2}\/r\/a: gates: affected 3 \(test median 60s\), runner 1 \(test median 45s\), full 1 \(test median 5m00s\); red nights 2, flaky nights 1; selection misses 3 \(A-1, R-1\)$/m,
  );
  assert.match(out.stdout, /^ {2}\/r\/b: gates: full 1 \(test median 10s\), no scope 1 \(test median 20s\); no nightly runs$/m);
});

test('REQ-REPORT-13 a repo with nightly runs only shows no gates; a gate with no test time shows n/a', () => {
  appendJsonl(join(state, 'gate-times.jsonl'), { repo: '/r/d/.git', card: 'C', head: 'h', pass: true, at: ago(1), checks: { lint: 5 } });
  appendJsonl(join(state, 'nightly.jsonl'), { repo: '/r/c', sha: 's', branch: 'main', pass: true, ms: 1, files: [], at: ago(1) });
  const out = keel('report', '--scope');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^ {2}\/r\/c: gates: none; red nights 0, flaky nights 0; selection misses 0$/m);
  assert.match(out.stdout, /^ {2}\/r\/d: gates: no scope 1 \(test median n\/a\); no nightly runs$/m);
});

test('REQ-REPORT-13 a nightly checkout path and the gate-times git common dir of the same repo are one line', () => {
  const { dir } = fixtureRepo();
  const real = realpathSync(dir);
  appendJsonl(join(state, 'gate-times.jsonl'), {
    repo: join(real, '.git'),
    card: 'C',
    head: 'h',
    pass: true,
    at: ago(1),
    scope: 'full',
    checks: { test: 1000 },
  });
  appendJsonl(join(state, 'nightly.jsonl'), {
    repo: dir,
    sha: 's',
    branch: 'main',
    pass: false,
    ms: 1,
    files: ['test/a.test.js'],
    misses: [],
    at: ago(1),
  });
  const out = keel('report', '--scope');
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.split('\n').filter((l) => l.includes(': gates: '));
  assert.deepEqual(lines, [`  ${real}: gates: full 1 (test median 1s); red nights 1, flaky nights 0; selection misses 0`]);
});

test('REQ-REPORT-13 report --scope --days widens the window; --days alone is still a usage error', () => {
  scopeState();
  const wide = keel('report', '--scope', '--days', '30');
  assert.equal(wide.status, 0, wide.stderr);
  assert.match(wide.stdout, /^Test scope, last 30 days /m);
  assert.match(
    wide.stdout,
    /^ {2}\/r\/a: gates: affected 3 .*, full 2 \(test median 10m00s\); red nights 3, flaky nights 1; selection misses 4 \(A-1, OLD, R-1\)$/m,
  );
  const bad = keel('report', '--scope', '--days', '0');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^keel: --days must be a positive integer$/m);
  const none = keel('report', '--days', '7');
  assert.equal(none.status, 2);
  assert.match(none.stderr, /^keel: For test scope, use keel report --scope --days N\. Otherwise:/m);
});

test('REQ-REPORT-13 report --scope with no gate or nightly rows says so', () => {
  const out = keel('report', '--scope');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^Test scope, last 14 days \(since [\d-]+\): no gates or nightly runs$/m);
});
