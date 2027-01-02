// REQ-MERGE-12, REQ-MERGE-13: a pending self-merge whose checks all pass but that stays BLOCKED by an unresolved review
// thread (branch protection's conversation rule, retire-runway PR 331, 2027-01-01): `keel poll --merge` names it (BUI-2976).
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { finishSelfMerges, pendingSelfMerges, recordSelfMerge } from '../src/merge.js';
import { fixtureRepo, tmp } from './helpers.js';

const PR = 'https://github.com/o/app/pull/7';
const SHA = 'a'.repeat(40);
let bin;
let oldPath;

/**
 * A fake gh: `pr view` prints `pr`, `api …actions/runs…` prints `runs`, and `api graphql` answers `threads` as the PR's
 * `reviewThreads` nodes, fails (exit 1) when `threads` is null, and answers no JSON for 'not json'. Calls are logged.
 */
const setGh = (state) => writeFileSync(join(bin, 'state.json'), JSON.stringify(state));
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-merge-threads-state-');
  bin = tmp('keel-merge-threads-bin-');
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(bin, 'calls.jsonl'))}, JSON.stringify(a) + '\\n');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(join(bin, 'state.json'))}, 'utf8'));
if (a[0] === 'api' && a[1] === 'graphql') {
  if (s.threads === null) { console.error('GraphQL: Could not resolve to a Repository'); process.exit(1); }
  if (s.threads === 'not json') console.log('<html>unicorn</html>');
  else console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: s.threads } } } } }));
} else if (a[0] === 'api') console.log(JSON.stringify(s.runs));
if (a[0] === 'pr' && a[1] === 'view') console.log(JSON.stringify(s.pr));
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
});
afterEach(() => {
  process.env.PATH = oldPath;
});

const calls = (...head) =>
  existsSync(join(bin, 'calls.jsonl'))
    ? readFileSync(join(bin, 'calls.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((a) => head.every((h, i) => a[i] === h))
    : [];

const ARMED = { mergeMethod: 'SQUASH' };
const gate = { __typename: 'StatusContext', context: 'keel/gate', state: 'SUCCESS' };
const check = (status, conclusion) => ({ __typename: 'CheckRun', name: 'checks', status, conclusion });
const blocked = ({ threads, auto = ARMED, merge = 'BLOCKED', rollup = [gate, check('COMPLETED', 'SUCCESS')] }) => ({
  pr: {
    state: 'OPEN',
    isDraft: false,
    headRefOid: SHA,
    mergeable: 'MERGEABLE',
    mergeStateStatus: merge,
    autoMergeRequest: auto,
    statusCheckRollup: rollup,
  },
  runs: [{ id: 41, name: 'Quality', status: 'completed', conclusion: 'success' }],
  threads,
});
const thread = (over) => ({
  isResolved: false,
  isOutdated: false,
  path: 'src/plan.js',
  line: 42,
  originalLine: 40,
  comments: { nodes: [{ author: { login: 'review-bot' }, body: 'The date is read twice.\n\nRead it once.' }] },
  ...over,
});
const LINE = 'src/plan.js:42 review-bot: The date is read twice.';

function fixture() {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: PR, sha: SHA });
  const comments = [];
  const logs = [];
  const client = { comment: async (id, body) => comments.push({ id, body }), done: async () => {}, stateType: async () => 'started' };
  const finish = (now) => finishSelfMerges({ repo: dir, config: { selfMergeTimeoutMinutes: 30 }, client, log: (m) => logs.push(m), now });
  return { dir, comments, logs, finish };
}

for (const [name, auto] of [
  ['with auto-merge armed', ARMED],
  ['without auto-merge', null],
])
  test(`REQ-MERGE-12 a BLOCKED PR ${name} with passed checks and an open thread settles at once as failed and names it`, async () => {
    const f = fixture();
    setGh(blocked({ auto, threads: [thread({})] }));
    const results = await f.finish();
    const reason = 'blocked by 1 unresolved review thread(s)';
    assert.deepEqual(results, [{ outcome: 'mergeFailed', issue: 'BUI-1', detail: reason }]);
    assert.equal(pendingSelfMerges(f.dir).length, 0);
    assert.equal(f.comments.length, 1);
    assert.equal(f.comments[0].id, 'BUI-1');
    const [comment] = calls('pr', 'comment');
    for (const text of [f.comments[0].body, comment[4], f.logs.join('\n')]) {
      assert.ok(text.includes(`keel: not merged: ${reason}.`), text);
      assert.ok(text.split('\n').includes(LINE), text);
      assert.doesNotMatch(text, /Read it once/, 'only the first line of the comment');
    }
    assert.deepEqual(calls('pr', 'merge'), []);
    const [graphql] = calls('api', 'graphql');
    assert.ok(graphql.includes('owner=o') && graphql.includes('name=app') && graphql.includes('number=7'), graphql.join(' '));
  });

test('REQ-MERGE-12 each open thread has its own line, in a code block so a comment can mention nobody', async () => {
  const f = fixture();
  const second = thread({ path: 'docs/a.md', line: null, originalLine: 7, comments: { nodes: [{ author: null, body: '@bot fix' }] } });
  setGh(blocked({ threads: [thread({}), null, second] }));
  await f.finish();
  assert.ok(f.comments[0].body.includes('blocked by 2 unresolved review thread(s)'), f.comments[0].body);
  assert.ok(f.comments[0].body.endsWith(`\n\n\`\`\`\n${LINE}\ndocs/a.md:7 ghost: @bot fix\n\`\`\``), f.comments[0].body);
});

test('REQ-MERGE-12 a resolved thread and an outdated thread do not count', async () => {
  const f = fixture();
  setGh(blocked({ threads: [thread({ isResolved: true }), thread({ isOutdated: true })] }));
  assert.deepEqual(await f.finish(), []);
  assert.equal(pendingSelfMerges(f.dir).length, 1);
  assert.deepEqual(f.comments, []);
  assert.deepEqual(f.logs, ['BUI-1: self-merge waits for merge state BLOCKED']);
});

for (const [why, state] of [
  ['a check is still pending', { rollup: [gate, check('IN_PROGRESS', null)] }],
  ['a check failed', { rollup: [gate, check('COMPLETED', 'FAILURE')] }],
  ['keel/gate is not reported', { rollup: [check('COMPLETED', 'SUCCESS')] }],
  ['the merge state is not BLOCKED', { merge: 'UNSTABLE' }],
])
  test(`REQ-MERGE-12 no thread is read and nothing fails while ${why}`, async () => {
    const f = fixture();
    setGh(blocked({ ...state, threads: [thread({})] }));
    assert.deepEqual(await f.finish(), []);
    assert.equal(pendingSelfMerges(f.dir).length, 1);
    assert.deepEqual(calls('api', 'graphql'), []);
  });

for (const [why, threads] of [
  ['gh api graphql fails', null],
  ['gh api graphql answers no JSON', 'not json'],
  ['gh api graphql answers no list of threads', {}],
])
  test(`REQ-MERGE-13 when ${why}, the PR waits with the same reason and the failed read is logged once`, async () => {
    const f = fixture();
    setGh(blocked({ threads }));
    assert.deepEqual(await f.finish(), []);
    assert.equal(pendingSelfMerges(f.dir).length, 1);
    assert.deepEqual(f.comments, []);
    const unread = f.logs.filter((l) => l.startsWith(`BUI-1: could not read the review threads of ${PR}: `));
    assert.equal(unread.length, 1, f.logs.join('\n'));
    assert.ok(f.logs.includes('BUI-1: self-merge waits for merge state BLOCKED'), f.logs.join('\n'));
    assert.equal(f.logs.length, 2, f.logs.join('\n'));
  });

test('REQ-MERGE-13 without auto-merge and with no open thread, a BLOCKED PR still times out as before', async () => {
  const f = fixture();
  setGh(blocked({ auto: null, threads: [] }));
  assert.deepEqual(await f.finish(), []);
  const [r] = await f.finish(Date.now() + 31 * 60_000);
  assert.equal(r.detail, 'checks not green after 30 minutes: merge state BLOCKED');
});
