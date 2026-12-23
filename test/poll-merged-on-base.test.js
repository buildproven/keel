import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { MERGED_SEARCH, mergedCommit } from '../src/git.js';
import { attemptedIssueIds, pollLedgerFile } from '../src/linear.js';
import { poll, pollExitCode } from '../src/poll.js';
import { refineIssue } from '../src/refine.js';
import { commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

// 2026-12-21: 54 of 295 blocked builder attempts in 30 days were "already done" (BUI-2731); base already said so.

const FAKE = new URL('./fake-worker.js', import.meta.url).pathname;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-merged-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-merged-log-'), 'calls.jsonl');
});

/** A fixture repo whose origin's main holds `commits` (each `[files, message]`) on top of the fixture base. */
function originRepo(commits = [[{ 'src/x.js': 'export const x = 1;\n' }, 'feat: x (#4)\n\nCloses T-7']]) {
  const { dir } = fixtureRepo();
  const remote = tmp('keel-merged-remote-');
  g(remote, 'init', '-q', '--bare');
  g(dir, 'remote', 'add', 'origin', remote);
  const shas = commits.map(([files, msg]) => commit(dir, files, msg));
  g(dir, 'push', '-q', 'origin', 'main');
  return { dir, shas };
}

const issueOf = (id, description = '- REQ-ADD-1: add shall sum.') => ({
  id,
  title: `issue ${id}`,
  description,
  priority: 2,
  createdAt: '2026-12-01',
  labels: ['Feature'],
  estimate: null,
  blockedBy: [],
});

/** An in-memory Linear client: open issues, comments, and the issues moved to Done. */
function fakeClient(issues) {
  const c = {
    comments: [],
    closed: [],
    listIssues: async () => issues,
    comment: async (id, body) => c.comments.push({ id, body }),
    review: async () => {},
    stateType: async () => 'started',
    done: async (id) => c.closed.push(id),
  };
  return c;
}

/** A runFn that records each card it was given and passes. */
function recorder() {
  const cards = [];
  return {
    cards,
    fn: ({ card }) => {
      cards.push(card);
      return { pass: true, tier: 0, attempt: 1, branch: `keel/${card.id}`, needsReview: false, followUps: [] };
    },
  };
}

/** A config whose only tier is the fake worker, so any refine or worker turn is recorded in KEEL_FAKE_LOG. */
const workerConfig = () =>
  fixtureConfig({ tiers: [{ provider: 'exec', model: 'cheap', effort: 'high', command: ['node', FAKE, 'pass'] }] });
const workerCalls = () => (existsSync(process.env.KEEL_FAKE_LOG) ? readFileSync(process.env.KEEL_FAKE_LOG, 'utf8').trim().split('\n') : []);
const pollRows = (dir) =>
  existsSync(pollLedgerFile())
    ? readFileSync(pollLedgerFile(), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((r) => r.repo === dir)
    : [];

const VAGUE = 'The x helper is wrong sometimes. Please make it right.';

test('REQ-LINEAR-64 a poll closes an issue a base commit names as merged, with no refine or worker turn', async () => {
  const { dir, shas } = originRepo();
  const client = fakeClient([issueOf('T-7', VAGUE)]);
  const build = recorder();
  const lines = [];
  const config = workerConfig();
  const results = await poll({
    repo: dir,
    project: 'x',
    client,
    config,
    base: 'origin/main',
    runFn: build.fn,
    refineFn: refineIssue,
    gateFn: null,
    log: (m) => lines.push(m),
  });
  assert.equal(results[0].outcome, 'alreadyDone');
  assert.equal(pollExitCode(results), 0);
  assert.equal(build.cards.length, 0, 'nothing is built');
  assert.deepEqual(workerCalls(), [], 'the fake worker records no call: no refine turn, no build turn');
  assert.deepEqual(client.closed, ['T-7']);
  assert.equal(client.comments.length, 1);
  const baseSha = g(dir, 'rev-parse', 'origin/main');
  assert.equal(
    client.comments[0].body,
    `keel: already merged on base in ${shas[0].slice(0, 7)} (feat: x (#4)); closed without a build. Checks green on base ${baseSha.slice(0, 12)}: test`,
  );
  assert.ok(attemptedIssueIds(dir).has('T-7'));
  assert.ok(
    pollRows(dir).some((r) => r.issue === 'T-7' && r.outcome === 'alreadyDone'),
    'the alreadyDone outcome is recorded',
  );
  assert.ok(lines.includes(`T-7: already merged on base in ${shas[0].slice(0, 7)}`), lines.join('\n'));
});

test('REQ-LINEAR-64 keel run <ID> (poll --issue) closes the merged issue, prints the merged line, and exits 0', async () => {
  const { dir, shas } = originRepo();
  const client = fakeClient([issueOf('T-7')]);
  const build = recorder();
  const lines = [];
  const results = await poll({
    repo: dir,
    project: 'x',
    client,
    config: fixtureConfig(),
    base: 'origin/main',
    runFn: build.fn,
    gateFn: null,
    issue: 'T-7',
    log: (m) => lines.push(m),
  });
  assert.equal(results[0].outcome, 'alreadyDone');
  assert.equal(pollExitCode(results), 0);
  assert.equal(build.cards.length, 0);
  assert.deepEqual(client.closed, ['T-7']);
  assert.ok(lines.includes(`T-7: already merged on base in ${shas[0].slice(0, 7)}`), lines.join('\n'));
  assert.ok(pollRows(dir).some((r) => r.issue === 'T-7' && r.outcome === 'alreadyDone' && r.byHand === true));
});

test('REQ-LINEAR-64 an issue no base commit names is built, and T-70 does not name T-7', async () => {
  const { dir } = originRepo([
    [{ 'src/x.js': 'export const x = 1;\n' }, 'feat: x (#4)\n\nCloses T-7'],
    [{ 'src/y.js': 'export const y = 1;\n' }, 'feat: y (#5)\n\nCloses T-70'],
  ]);
  const client = fakeClient([issueOf('T-7'), issueOf('T-8'), issueOf('T-70')]);
  const build = recorder();
  const results = await poll({
    repo: dir,
    project: 'x',
    client,
    config: fixtureConfig(),
    base: 'origin/main',
    runFn: build.fn,
    gateFn: null,
    limit: 3,
    log: () => {},
  });
  const by = Object.fromEntries(results.filter((r) => r.issue).map((r) => [r.issue, r.outcome]));
  assert.equal(by['T-7'], 'alreadyDone');
  assert.equal(by['T-70'], 'alreadyDone');
  assert.equal(by['T-8'], 'inReview');
  assert.deepEqual(
    build.cards.map((c) => c.id),
    ['T-8'],
  );
  assert.deepEqual(client.closed.sort(), ['T-7', 'T-70']);
  // Each merged comment names its own commit: T-7's is not T-70's.
  const t7 = client.comments.find((c) => c.id === 'T-7').body;
  assert.match(t7, /\(feat: x \(#4\)\)/);
  assert.doesNotMatch(t7, /feat: y/);
});

test('REQ-LINEAR-64 a base whose checks fail builds the issue and says the checks did not hold', async () => {
  const { dir, shas } = originRepo([
    [{ 'src/x.js': 'export const x = 1;\n' }, 'feat: x (#4)\n\nCloses T-7'],
    [{ 'test/red.test.js': "import assert from 'node:assert';\nassert.ok(false);\n" }, 'test: red'],
  ]);
  const client = fakeClient([issueOf('T-7')]);
  const build = recorder();
  const results = await poll({
    repo: dir,
    project: 'x',
    client,
    config: fixtureConfig(),
    base: 'origin/main',
    runFn: build.fn,
    gateFn: null,
    log: () => {},
  });
  assert.equal(results[0].outcome, 'inReview');
  assert.deepEqual(
    build.cards.map((c) => c.id),
    ['T-7'],
  );
  assert.deepEqual(client.closed, []);
  assert.match(
    client.comments[0].body,
    new RegExp(
      `^keel: merged in ${shas[0].slice(0, 7)} but the checks did not hold: check test failed on base [0-9a-f]{12}; building as written$`,
    ),
  );
});

test('REQ-LINEAR-64 mergedCommit reads Closes, Fixes, an ID subject, and (ID), with the ID bounded', () => {
  const { dir } = fixtureRepo();
  const named = (msg, id = 'T-7') => {
    const sha = commit(dir, { 'n.txt': `${msg}\n` }, msg);
    const found = mergedCommit(dir, 'HEAD', id);
    return found?.sha === sha ? found : null;
  };
  assert.deepEqual(named('feat: x (#4)\n\nCloses T-7'), { sha: g(dir, 'rev-parse', 'HEAD'), subject: 'feat: x (#4)' });
  assert.ok(named('fix: y\n\nFixes T-7'));
  assert.ok(named('T-7: the subject starts with the ID'));
  assert.ok(named('T-7 the subject starts with the ID and a space'));
  assert.ok(named('fix(T-7): a scope'));
  assert.ok(named('fix: z\n\ncloses T-7.'));
  for (const msg of [
    'feat: a\n\nCloses T-70',
    'feat: b\n\nCloses AT-7',
    'feat: c\n\nCloses T-7-2',
    'feat: d (AT-7)',
    'feat: e\n\nT-7: not the subject',
    'feat: f mentions T-7 only',
    'T-70: another issue',
    'T-7-x: another shape',
  ])
    assert.equal(named(msg), null, msg);
});

test('REQ-LINEAR-64 mergedCommit reads the first-parent history only, and the newest commit wins', () => {
  const { dir } = fixtureRepo();
  g(dir, 'checkout', '-q', '-b', 'side');
  commit(dir, { 's.txt': 's\n' }, 'feat: side\n\nCloses T-9');
  g(dir, 'checkout', '-q', 'main');
  commit(dir, { 'm.txt': 'm\n' }, 'chore: main moves');
  g(dir, 'merge', '-q', '--no-ff', '-m', 'Merge branch side', 'side');
  assert.equal(mergedCommit(dir, 'HEAD', 'T-9'), null, 'a second-parent commit is not on the first-parent history');
  const older = commit(dir, { 'a.txt': 'a\n' }, 'feat: a (T-5)');
  const newer = commit(dir, { 'b.txt': 'b\n' }, 'fix: b (T-5)');
  assert.equal(mergedCommit(dir, 'HEAD', 'T-5').sha, newer);
  assert.notEqual(older, newer);
});

test('REQ-LINEAR-64 mergedCommit reads a revert as the newest word: reverted work is not merged', () => {
  const { dir } = fixtureRepo();
  const first = commit(dir, { 'a.txt': 'a\n' }, 'fix(T-5): a (#3)');
  commit(dir, { 'a.txt': 'b\n' }, `Revert "fix(T-5): a (#3)"\n\nThis reverts commit ${first}.`);
  assert.equal(mergedCommit(dir, 'HEAD', 'T-5'), null);
  const again = commit(dir, { 'a.txt': 'c\n' }, 'fix(T-5): a again (#4)');
  assert.equal(mergedCommit(dir, 'HEAD', 'T-5').sha, again);
  // A revert that names the issue but no commit still takes the work out.
  commit(dir, { 'a.txt': 'd\n' }, 'Revert "fix(T-5): a again (#4)"');
  assert.equal(mergedCommit(dir, 'HEAD', 'T-5'), null);
});

test('REQ-LINEAR-64 a revert that names the reverted commit, not the issue, takes the work out', () => {
  // GitHub's revert of a squash commit whose only issue reference is the body's `Closes T-7`.
  const { dir } = fixtureRepo();
  const squash = commit(dir, { 'x.txt': 'x\n' }, 'feat: x (#4)\n\nCloses T-7');
  assert.equal(mergedCommit(dir, 'HEAD', 'T-7').sha, squash);
  const revert = commit(dir, { 'x.txt': null }, `Revert "feat: x (#4)" (#5)\n\nThis reverts commit ${squash.slice(0, 7)}.`);
  assert.equal(mergedCommit(dir, 'HEAD', 'T-7'), null, 'an abbreviated sha names the commit too');
  // Reverting the revert puts the work back: the original commit counts again.
  commit(dir, { 'x.txt': 'x\n' }, `Revert "Revert "feat: x (#4)" (#5)"\n\nThis reverts commit ${revert}.`);
  assert.equal(mergedCommit(dir, 'HEAD', 'T-7').sha, squash);
});

test('REQ-LINEAR-64 a poll builds an issue whose merged commit a newer commit reverts', async () => {
  const { dir, shas } = originRepo();
  commit(dir, { 'src/x.js': null }, `Revert "feat: x (#4)" (#5)\n\nThis reverts commit ${shas[0]}.`);
  g(dir, 'push', '-q', 'origin', 'main');
  const client = fakeClient([issueOf('T-7')]);
  const build = recorder();
  const results = await poll({
    repo: dir,
    project: 'x',
    client,
    config: fixtureConfig(),
    base: 'origin/main',
    runFn: build.fn,
    gateFn: null,
    log: () => {},
  });
  assert.equal(results[0].outcome, 'inReview');
  assert.deepEqual(
    build.cards.map((c) => c.id),
    ['T-7'],
  );
  assert.deepEqual(client.closed, []);
});

test('REQ-LINEAR-64 mergedCommit searches the last 2000 commits of base by default, and no further', () => {
  assert.equal(MERGED_SEARCH, 2000);
  const { dir } = fixtureRepo();
  const sha = commit(dir, { 'a.txt': 'a\n' }, 'feat: a (T-5)');
  commit(dir, { 'b.txt': 'b\n' }, 'chore: b');
  assert.equal(mergedCommit(dir, 'HEAD', 'T-5').sha, sha);
  assert.equal(mergedCommit(dir, 'HEAD', 'T-5', 1), null, 'a commit past the limit is not read');
  assert.equal(mergedCommit(dir, 'HEAD', 'T-5', 2).sha, sha);
});
