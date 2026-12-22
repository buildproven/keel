// BUI-1637: poll's recovery paths keep their state: a failed move to Done, an `--issue` row written before an error,
// comments on a freed worktree, a spaced citation, locked companions, and where a follow-up is filed.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { DEFAULTS } from '../src/config.js';
import { readJsonl } from '../src/ledger.js';
import { attemptedIssueIds, cardFromIssue, pendingFollowUps, pollLedgerFile } from '../src/linear.js';
import { poll, pollExitCode, queueFollowUps } from '../src/poll.js';
import { commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-poll-recovery-state-');
});

const issue = {
  id: 'BUI-1018',
  title: 'post the first comment',
  description: '- REQ-1: post it.',
  priority: 2,
  createdAt: '2026-09-01',
  labels: ['Feature'],
  estimate: null,
  blockedBy: [],
};
const rows = () => readJsonl(pollLedgerFile());

/** A Linear whose move to Done fails `fails` times, then works; `calls` records comments and moves in order. */
function doneClient(fails, listed = [issue]) {
  const calls = [];
  let left = fails;
  return {
    calls,
    comments: () => calls.filter((c) => c.op === 'comment'),
    listIssues: async () => listed,
    comment: async (id, body) => calls.push({ op: 'comment', id, body }),
    done: async (id) => {
      calls.push({ op: 'done', id });
      if (left-- > 0) throw new Error('Linear API error: no "completed"-type state found on the team');
    },
    review: async () => {},
    stateType: async () => 'started',
  };
}

test('REQ-LINEAR-33 a refine ALREADY_DONE whose move to Done fails is recorded, so the next poll moves it again with no refine turn', async () => {
  const { dir, base } = fixtureRepo();
  const vague = { ...issue, description: 'The first comment is wrong sometimes.' };
  const client = doneClient(1, [vague]);
  let refined = 0;
  const refineFn = () => {
    refined++;
    return { tier: 0, output: '', parsed: { kind: 'done', evidence: `commit ${base.slice(0, 10)}` } };
  };
  const runFn = () => assert.fail('a proven-done issue is never built');
  const config = fixtureConfig();
  await assert.rejects(poll({ repo: dir, project: 'x', client, config, runFn, refineFn }), /completed/);
  const [row] = rows().filter((r) => r.issue === 'BUI-1018');
  assert.equal(row.outcome, 'reportFailed');
  assert.equal(row.unclosed, true);
  assert.equal(client.comments().length, 1, 'one "stays open" comment');
  const second = await poll({ repo: dir, project: 'x', client, config, runFn, refineFn });
  assert.equal(refined, 1, 'the paid refine turn is not run again');
  assert.equal(second[0].outcome, 'alreadyDone');
  assert.equal(rows().at(-1).outcome, 'alreadyDone');
  assert.equal(client.comments().length, 2);
  assert.match(client.comments()[1].body, /moved to Done: the evidence that this issue is already done held at an earlier poll/);
});

test('REQ-LINEAR-30 after a failed move to Done, each poll and `--issue` move it again without a build or a second "stays open" comment', async () => {
  const { dir } = fixtureRepo();
  const sha = commit(dir, { 'src/post.js': 'export const post = () => 1;\n' }, 'feat: first comment');
  const client = doneClient(2);
  let built = 0;
  const runFn = () => {
    built++;
    return {
      pass: false,
      stopped: 'blocked',
      failure: `already satisfied: commit ${sha.slice(0, 7)} added it.`,
      branch: 'keel/BUI-1018',
      worktree: '/nonexistent/wt',
    };
  };
  const config = fixtureConfig();
  await assert.rejects(poll({ repo: dir, project: 'x', client, config, runFn }), /completed/);
  assert.match(
    client.comments()[0].body,
    /stays open\. Close it by hand; the next poll, or `keel poll --issue BUI-1018`, tries only the move again/,
  );
  // The next ordinary poll only moves it; the move fails again, visibly.
  const again = await poll({ repo: dir, project: 'x', client, config, runFn });
  assert.equal(built, 1, 'no second build');
  assert.deepEqual(again[0], {
    outcome: 'closeFailed',
    issue: 'BUI-1018',
    detail: 'Linear API error: no "completed"-type state found on the team',
  });
  assert.equal(pollExitCode(again), 1);
  assert.equal(client.comments().length, 1, 'no second "stays open" comment');
  // The explicit retry the comment names moves it, and records who asked.
  const byHand = await poll({ repo: dir, project: 'x', client, config, runFn, issue: 'BUI-1018' });
  assert.equal(built, 1, 'the retry builds nothing');
  assert.equal(byHand.at(-1).outcome, 'alreadyDone');
  assert.equal(rows().at(-1).byHand, true);
  assert.ok(attemptedIssueIds(dir).has('BUI-1018'));
});

test('REQ-LINEAR-14 an `--issue` run whose report fails records its reportFailed row with byHand', async () => {
  const { dir } = fixtureRepo();
  const client = {
    listIssues: async () => [issue],
    comment: async () => {
      throw new Error('Linear API error: rate limited');
    },
    review: async () => {},
    stateType: async () => 'started',
  };
  const runFn = () => ({ pass: false, stopped: 'max-attempts', failure: 'red', branch: 'keel/BUI-1018', worktree: '/nonexistent/wt' });
  await assert.rejects(poll({ repo: dir, project: 'x', client, config: fixtureConfig(), runFn, issue: 'BUI-1018' }), /rate limited/);
  const [row] = rows().filter((r) => r.issue === 'BUI-1018');
  assert.equal(row.outcome, 'reportFailed');
  assert.equal(row.byHand, true, 'the human start is kept for the touch rate (REQ-LED-16)');
});

test('REQ-RUN-51 a run that kept no worktree is reported without "Worktree kept at null" or a branch to clean', async () => {
  const cases = [
    { result: { stopped: 'held-out-author', failure: 'the author wrote no new test file' }, state: 'started' },
    { result: { stopped: 'blocked', failure: 'needs a decision' }, state: 'started' },
    { result: { stopped: 'auth', failure: 'Not logged in' }, state: 'completed' },
  ];
  for (const { result, state } of cases) {
    process.env.KEEL_STATE_DIR = tmp('keel-poll-recovery-state-');
    const { dir } = fixtureRepo();
    const said = [];
    const client = {
      listIssues: async () => [issue],
      comment: async (id, body) => said.push(body),
      review: async () => {},
      stateType: async () => state,
    };
    const runFn = () => ({ pass: false, branch: 'keel/BUI-1018', worktree: null, ...result });
    await poll({ repo: dir, project: 'x', client, config: fixtureConfig(), runFn });
    assert.equal(said.length, 1, result.stopped);
    assert.doesNotMatch(said[0], /null/, result.stopped);
    assert.match(
      said[0],
      state === 'completed' ? /Keel kept no worktree or branch for it\./ : /No worktree or branch kept\./,
      result.stopped,
    );
    assert.doesNotMatch(said[0], /keel clean/, result.stopped);
  }
});

test('REQ-LINEAR-27 a cited path with spaces whose last word has no dot is found in the commit and keeps its line', () => {
  const { dir } = fixtureRepo({ 'scripts/quality gate': '#!/bin/sh\nset -e\nnpm test\n' });
  const head = g(dir, 'rev-parse', 'HEAD');
  queueFollowUps(
    dir,
    null,
    [{ kind: 'bug', title: 'Audit #19: the gate script hides failures', detail: 'medium scripts/quality gate:3' }],
    head,
  );
  assert.deepEqual(pendingFollowUps(dir)[0].cite, { path: 'scripts/quality gate', line: 3, text: 'npm test', ref: head });
});

test('REQ-LINEAR-43 a locked file every test-adding card changed gets its allowEdits entry even when a path glob already covers it', async () => {
  const { dir } = fixtureRepo({ 'src/sub.js': 'export const sub = (a, b) => b - a;\n', 'test/basic.test.js': 'ok\n' });
  for (const i of [1, 2]) commit(dir, { [`test/c${i}.test.js`]: 'ok\n', 'test/conftest.py': `# ${i}\n` }, `BUI-${i}: card ${i}`);
  queueFollowUps(
    dir,
    'BUI-7',
    [{ kind: 'bug', title: 'sub() subtracts in the wrong order', detail: 'src/sub.js:1' }],
    g(dir, 'rev-parse', 'HEAD'),
  );
  const created = [];
  const client = {
    listIssues: async () => [],
    comment: async () => {},
    stateType: async () => 'completed',
    createIssue: async (sourceId, fields) => created.push(fields) && 'BUI-700',
  };
  await poll({ repo: dir, project: 'keel', client, config: { ...DEFAULTS }, runFn: () => assert.fail('no run'), limit: 0 });
  const description = created[0].description;
  assert.equal(
    /```keel\n([\s\S]*?)\n```/.exec(description)[1],
    'kind: bug\nsize: S\npaths: src/**, test/**, **/*.md\nallowEdits: test/conftest.py',
  );
  assert.deepEqual(cardFromIssue({ id: 'BUI-700', title: 't', description, labels: [], estimate: null }).allowEdits, ['test/conftest.py']);
});

/** An in-memory Linear with one list of issues per project; createIssue records the project it filed in. */
function routeClient() {
  const created = [];
  return {
    created,
    listIssues: async () => [],
    comment: async () => {},
    stateType: async () => 'completed',
    setDescription: async () => {},
    createIssue: async (sourceId, fields, project) => {
      created.push({ sourceId, fields, project });
      return `BUI-${900 + created.length}`;
    },
  };
}
const fileOnly = (dir, client, extra = {}) =>
  poll({
    repo: dir,
    project: 'dead-man-working',
    client,
    config: fixtureConfig({ followUpsPerDay: 5, linearProject: 'dead-man-working' }),
    runFn: () => assert.fail('file-only must not build'),
    fileOnly: true,
    ...extra,
  });

test('REQ-LINEAR-48 a path an unmerged branch of the built repo adds stays in the product project even when Keel has the same file', async () => {
  const { dir } = fixtureRepo();
  g(dir, 'checkout', '-q', '-b', 'feature');
  commit(dir, { 'src/scan.js': 'export const scan = () => 1;\n' }, 'add scan');
  g(dir, 'checkout', '-q', 'main');
  // Found on main, which lacks the file, so the item has no cite and its own commit has no such path.
  queueFollowUps(dir, 'BUI-1711', [{ kind: 'bug', title: 'scan returns 1', detail: 'src/scan.js:1 returns 1' }], 'HEAD');
  const client = routeClient();
  await fileOnly(dir, client);
  assert.equal(client.created[0].project, 'dead-man-working');
  assert.equal(client.created[0].sourceId, 'BUI-1711');
});

test("REQ-LINEAR-22 a Keel finding whose route cannot be read (Keel's keel.json does not load) is charged a try and leaves the queue", async () => {
  const { dir } = fixtureRepo();
  const keelRoot = fixtureRepo({ 'keel.json': '{ not json\n' }).dir;
  const finding = { kind: 'bug', title: 'keel gate drops a log line', detail: 'keel src/gate.js:95 drops it' };
  queueFollowUps(dir, 'BUI-1711', [finding], 'HEAD');
  const client = routeClient();
  for (let i = 0; i < 3; i++) {
    const r = await fileOnly(dir, client, { keelRoot });
    assert.equal(r[0]?.outcome, 'followUpsFailed', `poll ${i + 1} fails visibly`);
  }
  assert.equal(rows().filter((r) => r.outcome === 'file-error').length, 3);
  assert.deepEqual(pendingFollowUps(dir, 3), [], 'after 3 tries the item leaves the queue');
  assert.deepEqual(client.created, []);
});
