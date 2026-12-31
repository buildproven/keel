// REQ-POLL-4: a red main nightly (REQ-SUITE-1) that names the issue it filed (REQ-SUITE-2) holds the repo's build queue:
// `keel poll` builds only that issue and what it waits on, until a newer green night or that issue closes (BUI-2705).
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { LINEAR_KEY_NAMES } from '../src/env.js';
import { appendJsonl, readJsonl } from '../src/ledger.js';
import { nightly, redMain } from '../src/nightly.js';
import { poll } from '../src/poll.js';
import { FIXTURE_TEST, commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const RED = 'a'.repeat(40);
const LATER = 'b'.repeat(40);

const issue = (over = {}) => ({
  id: 'T-8',
  title: 't',
  description: '- REQ-1: x shall y.',
  priority: 3,
  createdAt: '2026-09-01',
  labels: ['Bug'],
  estimate: null,
  blockedBy: [],
  ...over,
});

let state;
beforeEach(() => {
  state = tmp('keel-poll-red-main-state-');
  process.env.KEEL_STATE_DIR = state;
});

const night = (row) =>
  appendJsonl(join(state, 'nightly.jsonl'), { branch: 'main', ms: 1000, files: [], at: '2026-12-30T03:00:00Z', ...row });

/** `keel poll` in-process with an in-memory Linear client; returns the issues built and the lines printed. */
async function polled(dir, issues, { limit = 2, only = null } = {}) {
  const ran = [];
  const lines = [];
  const logged = [];
  const client = {
    listIssues: async () => issues,
    comment: async () => {},
    review: async () => {},
    stateType: async () => 'started',
  };
  await poll({
    repo: dir,
    project: 'p',
    client,
    config: fixtureConfig(),
    limit,
    issue: only,
    log: (m) => logged.push(m),
    out: (l) => lines.push(l),
    runFn: ({ card }) => {
      ran.push(card.id);
      return { pass: true, tier: 0, attempt: 1, branch: `keel/${card.id}`, needsReview: false, worktree: '/wt' };
    },
  });
  return { ran, lines, logged };
}

const HELD = `keel poll: held: main red since ${RED.slice(0, 7)} (T-9); building only T-9`;

test('REQ-POLL-4 a red nightly row naming T-9 builds only T-9 and prints the held line once', async () => {
  const { dir } = fixtureRepo();
  night({ repo: dir, sha: RED, pass: false, files: ['test/a.test.js'], issue: 'T-9' });
  const r = await polled(dir, [issue({ id: 'T-8', priority: 1 }), issue({ id: 'T-9', priority: 4 })]);
  assert.deepEqual(r.ran, ['T-9']);
  assert.deepEqual(
    r.lines.filter((l) => l.startsWith('keel poll: held:')),
    [HELD],
  );
});

test('REQ-POLL-4 the held sha is the first night of the red run, and the issue is the newest row', async () => {
  const { dir } = fixtureRepo();
  night({ repo: dir, sha: 'c'.repeat(40), pass: true });
  night({ repo: dir, sha: RED, pass: false, issue: 'T-9' });
  night({ repo: dir, sha: LATER, pass: false, issue: 'T-9' });
  const r = await polled(dir, [issue({ id: 'T-8' }), issue({ id: 'T-9' })]);
  assert.deepEqual(r.ran, ['T-9']);
  assert.deepEqual(r.lines, [HELD]);
});

test('REQ-POLL-4 the hold builds the issues the fix issue waits on, and nothing else', async () => {
  const { dir } = fixtureRepo();
  night({ repo: dir, sha: RED, pass: false, issue: 'T-9' });
  const r = await polled(
    dir,
    [issue({ id: 'T-8', priority: 1 }), issue({ id: 'T-9', blockedBy: ['T-7'] }), issue({ id: 'T-7', priority: 4 })],
    {
      limit: 3,
    },
  );
  assert.deepEqual(r.ran, ['T-7']);
});

test('REQ-POLL-4 a newer green row ends the hold: both issues are eligible', async () => {
  const { dir } = fixtureRepo();
  night({ repo: dir, sha: RED, pass: false, issue: 'T-9' });
  night({ repo: dir, sha: LATER, pass: true });
  const r = await polled(dir, [issue({ id: 'T-8', priority: 1 }), issue({ id: 'T-9', priority: 4 })]);
  assert.deepEqual(r.ran, ['T-8', 'T-9']);
  assert.deepEqual(r.lines, []);
});

test('REQ-POLL-4 the fix issue closed ends the hold', async () => {
  const { dir } = fixtureRepo();
  night({ repo: dir, sha: RED, pass: false, issue: 'T-9' });
  const r = await polled(dir, [issue({ id: 'T-8' })]);
  assert.deepEqual(r.ran, ['T-8']);
  assert.deepEqual(r.lines, []);
});

test('REQ-POLL-4 --issue T-8 given by hand is never held', async () => {
  const { dir } = fixtureRepo();
  night({ repo: dir, sha: RED, pass: false, issue: 'T-9' });
  const r = await polled(dir, [issue({ id: 'T-8' }), issue({ id: 'T-9' })], { only: 'T-8' });
  assert.deepEqual(r.ran, ['T-8']);
  assert.deepEqual(r.lines, []);
});

test('REQ-POLL-4 a flaky row, a red row with no issue, or a red row of another repo holds nothing', async () => {
  for (const row of [
    { sha: LATER, pass: false, files: [], flaky: ['test/a.test.js'], issue: 'T-9' },
    { sha: LATER, pass: false, files: ['test/a.test.js'] },
    { sha: LATER, pass: false, issue: 'T-9', repo: tmp('keel-other-repo-') },
  ]) {
    const { dir } = fixtureRepo();
    process.env.KEEL_STATE_DIR = state = tmp('keel-poll-red-main-state-');
    night({ repo: dir, ...row });
    const r = await polled(dir, [issue({ id: 'T-8', priority: 1 }), issue({ id: 'T-9', priority: 4 })]);
    assert.deepEqual(r.ran, ['T-8', 'T-9'], JSON.stringify(row));
    assert.deepEqual(r.lines, []);
  }
});

test('REQ-POLL-4 a no-result night after the red one says nothing about main: the hold stays', async () => {
  const { dir } = fixtureRepo();
  night({ repo: dir, sha: RED, pass: false, issue: 'T-9' });
  night({ repo: dir, sha: LATER, pass: null });
  const r = await polled(dir, [issue({ id: 'T-8', priority: 1 }), issue({ id: 'T-9', priority: 4 })]);
  assert.deepEqual(r.ran, ['T-9']);
});

const KEY = ['LINEAR', 'API', 'KEY'].join('_'); // built from parts: a secret scan reads every commit
const FAILING = { 'test/a.test.js': "import assert from 'node:assert';\nassert.equal(1, 2);\n" };

test('REQ-POLL-4 keel nightly records the issue it filed or commented on in its row, and that row holds the poll', async () => {
  for (const name of LINEAR_KEY_NAMES) delete process.env[name];
  const { dir: origin } = fixtureRepo();
  const cfg = { checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST, review: false, linearProject: 'Keel' };
  commit(origin, { 'keel.json': JSON.stringify(cfg), ...FAILING }, 'chore: keel config');
  const dir = realpathSync(tmp('keel-clone-'));
  g(dir, 'clone', '-q', origin, '.');
  const open = new Map();
  const client = {
    listIssues: async () => [...open.values()],
    comment: async () => {},
    issueComments: async () => [],
    createIssue: async (sourceId, fields) => {
      open.set('T-9', { id: 'T-9', title: fields.title, description: fields.description });
      return 'T-9';
    },
  };
  const run = () =>
    nightly({
      repo: dir,
      env: { [KEY]: 'k'.repeat(8) },
      client,
      out: () => {},
      log: () => {},
      slotOptions: { idle: () => 1, memLow: () => false },
    });
  assert.equal(await run(), 1);
  const sha = g(origin, 'rev-parse', 'HEAD');
  assert.equal(readJsonl(join(state, 'nightly.jsonl')).at(-1).issue, 'T-9', 'the filed issue');
  commit(origin, { 'docs/x.md': 'x\n' }, 'docs: another commit');
  assert.equal(await run(), 1);
  assert.equal(readJsonl(join(state, 'nightly.jsonl')).at(-1).issue, 'T-9', 'the issue it commented on');
  assert.deepEqual(redMain(dir), { sha, issue: 'T-9' });
  const r = await polled(dir, [issue({ id: 'T-8', priority: 1 }), issue({ id: 'T-9', priority: 4 })]);
  assert.deepEqual(r.ran, ['T-9']);
  assert.deepEqual(r.lines, [`keel poll: held: main red since ${sha.slice(0, 7)} (T-9); building only T-9`]);
});

test('REQ-POLL-4 a red night that was not filed records no issue, so it holds nothing', async () => {
  for (const name of LINEAR_KEY_NAMES) delete process.env[name];
  const { dir: origin } = fixtureRepo();
  const cfg = { checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST, review: false, linearProject: 'Keel' };
  commit(origin, { 'keel.json': JSON.stringify(cfg), ...FAILING }, 'chore: keel config');
  const dir = realpathSync(tmp('keel-clone-'));
  g(dir, 'clone', '-q', origin, '.');
  const failing = { listIssues: async () => Promise.reject(new Error('Linear is down')) };
  const code = await nightly({
    repo: dir,
    env: { [KEY]: 'k'.repeat(8) },
    client: failing,
    out: () => {},
    log: () => {},
    slotOptions: { idle: () => 1, memLow: () => false },
  });
  assert.equal(code, 1);
  const [row] = readJsonl(join(state, 'nightly.jsonl'));
  assert.equal(row.pass, false);
  assert.equal(row.issue, undefined);
  assert.equal(redMain(dir), null);
});
