import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { pollLedgerFile } from '../src/linear.js';
import { readJsonl } from '../src/ledger.js';
import { finishSelfMerges, pendingSelfMerges, recordSelfMerge } from '../src/merge.js';
import { run } from '../src/run.js';
import { fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const builder = { provider: 'exec', family: 'claude', model: 'exec-good', effort: 'low', command: ['node', FAKE, 'good'] };
const reviewer = {
  provider: 'exec',
  family: 'codex',
  model: 'exec-review',
  effort: 'high',
  command: ['node', '-e', "require('fs').readFileSync(0); console.log('VERDICT: pass')"],
};
const CARD = '# BUI-9: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n';
const URL_ = 'https://example.test/pr/7';
const SHA = 'a'.repeat(40);

let bin;
let ghLog;
let ghState;
let oldPath;

/**
 * A fake `gh`: `pr view` prints the next entry of `views` (the last one repeats), `api …actions/runs…` prints `runs`,
 * other `api` calls print `1` (one required check, auto-merge allowed), `pr create` prints the PR URL, and `pr merge`
 * exits `mergeExit`. Every call is logged.
 */
const setGh = (state) => writeFileSync(ghState, JSON.stringify({ seen: 0, ...state }));

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
  bin = tmp('keel-bin-');
  ghLog = join(bin, 'calls.jsonl');
  ghState = join(bin, 'state.json');
  setGh({});
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(a) + '\\n');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(ghState)}, 'utf8'));
if (a[0] === 'api' && a.some((x) => x.includes('actions/runs'))) { console.log(JSON.stringify(s.runs ?? [])); process.exit(0); }
if (a[0] === 'api') { console.log('1'); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'view') {
  const views = s.views ?? [];
  console.log(JSON.stringify(views[Math.min(s.seen, views.length - 1)]));
  fs.writeFileSync(${JSON.stringify(ghState)}, JSON.stringify({ ...s, seen: s.seen + 1 }));
  process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'create') { console.log(${JSON.stringify(URL_)}); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'merge') { if (s.mergeExit) console.error('merge refused'); process.exit(s.mergeExit ?? 0); }
process.exit(0);
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
});

afterEach(() => {
  process.env.PATH = oldPath;
});

const prCalls = (verb) =>
  existsSync(ghLog)
    ? readFileSync(ghLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((a) => a[0] === 'pr' && a[1] === verb)
    : [];
const pollRows = () => readJsonl(pollLedgerFile());

function repoWithRemote() {
  const { dir } = fixtureRepo();
  const remote = tmp('keel-remote-');
  g(remote, 'init', '-q', '--bare');
  g(dir, 'remote', 'add', 'origin', remote);
  return dir;
}

const runMerge = (repo, card = parseCard(CARD)) =>
  run({ repo, card, config: fixtureConfig({ review: true, tiers: [builder, reviewer] }), pr: true, merge: true });

function fakeClient() {
  const calls = [];
  return {
    calls,
    comment: async (id, body) => calls.push({ id, body }),
    done: async (id) => calls.push({ id, action: 'done' }),
    stateType: async () => 'started',
  };
}

const view = (over = {}) => ({
  state: 'OPEN',
  isDraft: false,
  headRefOid: SHA,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  statusCheckRollup: [
    { __typename: 'StatusContext', context: 'keel/gate', state: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ],
  ...over,
});

test('REQ-MERGE-9 keel run --merge records a pending self-merge of the certified SHA when GitHub accepts auto-merge', () => {
  const repo = repoWithRemote();
  const r = runMerge(repo);
  assert.equal(r.pass, true, r.failure);
  assert.equal(r.merge.state, 'auto');
  assert.deepEqual(prCalls('merge'), [['pr', 'merge', URL_, '--auto', '--squash', '--match-head-commit', r.receipt.head]]);
  const pending = pendingSelfMerges(repo);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].issue, 'BUI-9');
  assert.equal(pending[0].pr, URL_);
  assert.equal(pending[0].sha, r.receipt.head);
  assert.ok(!Number.isNaN(Date.parse(pending[0].since)), 'the row has its start time, as recordSelfMerge writes it');
  const row = pollRows().find((x) => x.outcome === 'self-merge');
  assert.equal(row.repo, repo);
});

test('REQ-MERGE-9 every accepted auto-merge gets a backstop; a refused call or a run without --merge does not', () => {
  let repo = repoWithRemote();
  setGh({ mergeExit: 1 });
  const refused = runMerge(repo);
  assert.equal(refused.merge.selfMerge, true);
  assert.deepEqual(pendingSelfMerges(repo), [], 'keel poll records the REQ-MERGE-1 fallback row, not keel run');
  repo = repoWithRemote();
  setGh({});
  const handCard = runMerge(repo, parseCard(CARD.replace('BUI-9: ', ''), 'cards/fix-add.md'));
  assert.equal(handCard.merge.state, 'auto');
  assert.deepEqual(
    pendingSelfMerges(repo).map(({ issue, pr, sha }) => ({ issue, pr, sha })),
    [{ issue: null, pr: URL_, sha: handCard.receipt.head }],
  );
  repo = repoWithRemote();
  const plain = run({ repo, card: parseCard(CARD), config: fixtureConfig({ review: true, tiers: [builder, reviewer] }), pr: true });
  assert.equal(plain.pass, true, plain.failure);
  assert.deepEqual(pendingSelfMerges(repo), []);
});

test('REQ-MERGE-9 a hand-written card backstop settles without a Linear call', async () => {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: null, pr: URL_, sha: SHA });
  setGh({ views: [view({ state: 'MERGED' })] });
  const client = fakeClient();
  const results = await finishSelfMerges({ repo: dir, config: { selfMergeTimeoutMinutes: 30 }, client, log: () => {} });
  assert.deepEqual(client.calls, []);
  assert.deepEqual(results, []);
  assert.deepEqual(pendingSelfMerges(dir), []);
});

test('REQ-MERGE-10 keel poll --merge settles a PR GitHub already merged as self-merged and never calls gh pr merge', async () => {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: URL_, sha: SHA });
  setGh({ views: [view({ state: 'MERGED' })] });
  const client = fakeClient();
  const results = await finishSelfMerges({ repo: dir, config: { selfMergeTimeoutMinutes: 30 }, client, log: () => {} });
  assert.deepEqual(prCalls('merge'), []);
  assert.ok(pollRows().some((r) => r.outcome === 'self-merged' && r.detail.pr === URL_ && r.detail.sha === SHA));
  assert.ok(!results.some((r) => r.outcome === 'mergeFailed'));
  assert.deepEqual(pendingSelfMerges(dir), []);
});

test('REQ-MERGE-10 a merge call that fails because GitHub merged the PR meanwhile settles as self-merged, not as a failure', async () => {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: URL_, sha: SHA });
  setGh({ views: [view(), view({ state: 'MERGED' })], mergeExit: 1 });
  const client = fakeClient();
  const results = await finishSelfMerges({ repo: dir, config: { selfMergeTimeoutMinutes: 30 }, client, log: () => {} });
  assert.equal(prCalls('merge').length, 1);
  assert.ok(!results.some((r) => r.outcome === 'mergeFailed'), JSON.stringify(results));
  assert.ok(pollRows().some((r) => r.outcome === 'self-merged' && r.detail.pr === URL_));
  assert.ok(!pollRows().some((r) => r.outcome === 'self-merge-failed'));
  assert.deepEqual(prCalls('comment'), [], 'no "not merged" comment on a merged PR');
  assert.deepEqual(client.calls[0], { id: 'BUI-1', action: 'done' });
});

test('REQ-MERGE-10 a merge call that fails on a PR still open is still reported as a failure', async () => {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: URL_, sha: SHA });
  setGh({ views: [view()], mergeExit: 1 });
  const results = await finishSelfMerges({ repo: dir, config: { selfMergeTimeoutMinutes: 30 }, client: fakeClient(), log: () => {} });
  assert.match(results.find((r) => r.outcome === 'mergeFailed')?.detail ?? '', /gh pr merge failed: merge refused/);
});

test('REQ-MERGE-10 a failed backstop merge stays pending while GitHub auto-merge remains armed', async () => {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: URL_, sha: SHA });
  setGh({
    views: [view({ autoMergeRequest: { mergeMethod: 'SQUASH' } }), view({ autoMergeRequest: { mergeMethod: 'SQUASH' } })],
    mergeExit: 1,
  });
  const client = fakeClient();
  const results = await finishSelfMerges({ repo: dir, config: { selfMergeTimeoutMinutes: 30 }, client, log: () => {} });
  assert.deepEqual(results, []);
  assert.deepEqual(client.calls, []);
  assert.deepEqual(prCalls('comment'), []);
  assert.equal(pendingSelfMerges(dir).length, 1);
});

test('REQ-MERGE-10 a backed-up PR behind its base with auto-merge on is left to the branch update, not failed', async () => {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: URL_, sha: SHA });
  setGh({ views: [view({ mergeStateStatus: 'BEHIND', autoMergeRequest: { mergeMethod: 'SQUASH' } })] });
  const logs = [];
  const results = await finishSelfMerges({
    repo: dir,
    config: { selfMergeTimeoutMinutes: 30 },
    client: fakeClient(),
    log: (m) => logs.push(m),
  });
  assert.deepEqual(results, []);
  assert.deepEqual(prCalls('merge'), []);
  assert.deepEqual(prCalls('comment'), []);
  assert.equal(pendingSelfMerges(dir).length, 1, 'still pending: REQ-LINEAR-58 records the updated head on it');
  assert.ok(
    logs.some((l) => l.includes('behind its base with auto-merge on')),
    logs.join('\n'),
  );
  assert.ok(prCalls('view')[0].at(-1).split(',').includes('autoMergeRequest'));
});

test('REQ-MERGE-10 an armed auto-merge with a failed non-required workflow stays pending for GitHub', async () => {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: URL_, sha: SHA });
  setGh({
    views: [view({ autoMergeRequest: { mergeMethod: 'SQUASH' } })],
    runs: [{ name: 'optional', status: 'completed', conclusion: 'failure' }],
  });
  const results = await finishSelfMerges({
    repo: dir,
    config: { selfMergeTimeoutMinutes: 30 },
    client: fakeClient(),
    log: () => {},
  });
  assert.deepEqual(results, []);
  assert.deepEqual(prCalls('merge'), []);
  assert.deepEqual(prCalls('comment'), []);
  assert.equal(pendingSelfMerges(dir).length, 1);
});

test('REQ-MERGE-10 an armed auto-merge with a failed non-required check stays pending for GitHub', async () => {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: URL_, sha: SHA });
  setGh({
    views: [
      view({
        autoMergeRequest: { mergeMethod: 'SQUASH' },
        statusCheckRollup: [
          { __typename: 'StatusContext', context: 'keel/gate', state: 'SUCCESS' },
          { __typename: 'CheckRun', name: 'optional', status: 'COMPLETED', conclusion: 'FAILURE' },
        ],
      }),
    ],
  });
  const results = await finishSelfMerges({
    repo: dir,
    config: { selfMergeTimeoutMinutes: 30 },
    client: fakeClient(),
    log: () => {},
  });
  assert.deepEqual(results, []);
  assert.deepEqual(prCalls('merge'), []);
  assert.deepEqual(prCalls('comment'), []);
  assert.equal(pendingSelfMerges(dir).length, 1);
});

test('REQ-MERGE-10 an armed auto-merge with a queued required check stays pending after the self-merge timeout', async () => {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: URL_, sha: SHA });
  setGh({
    views: [
      view({
        autoMergeRequest: { mergeMethod: 'SQUASH' },
        statusCheckRollup: [
          { __typename: 'StatusContext', context: 'keel/gate', state: 'SUCCESS' },
          { __typename: 'CheckRun', name: 'required-ci', status: 'QUEUED', conclusion: null },
        ],
      }),
    ],
  });
  const results = await finishSelfMerges({
    repo: dir,
    config: { selfMergeTimeoutMinutes: 30 },
    client: fakeClient(),
    log: () => {},
    now: Date.now() + 31 * 60_000,
  });
  assert.deepEqual(results, []);
  assert.deepEqual(prCalls('merge'), []);
  assert.deepEqual(prCalls('comment'), []);
  assert.equal(pendingSelfMerges(dir).length, 1);
});
