import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { attemptedIssueIds } from '../src/linear.js';
import { finishSelfMerges, pendingSelfMerges, recordSelfMerge } from '../src/merge.js';
import { fixtureRepo, tmp } from './helpers.js';

const PR = 'https://example.test/pr/7';
const SHA = 'a'.repeat(40);
let bin;
let oldPath;

/** A fake gh: `pr view` prints `pr`, `api …actions/runs…` prints `runs`, `run rerun` exits `rerunExit`; calls are logged. */
const setGh = (state) => writeFileSync(join(bin, 'state.json'), JSON.stringify(state));
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-merge-rerun-state-');
  bin = tmp('keel-merge-rerun-bin-');
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(bin, 'calls.jsonl'))}, JSON.stringify(a) + '\\n');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(join(bin, 'state.json'))}, 'utf8'));
if (a[0] === 'api') console.log(JSON.stringify(s.runs));
if (a[0] === 'pr' && a[1] === 'view') console.log(JSON.stringify(s.pr));
if (a[0] === 'run' && s.rerunExit) { console.error('run cannot be rerun'); process.exit(s.rerunExit); }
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
const red = ({ gate = 'SUCCESS', merge = 'BLOCKED', auto = { mergeMethod: 'SQUASH' } } = {}) => ({
  pr: {
    state: 'OPEN',
    isDraft: false,
    headRefOid: SHA,
    mergeable: 'MERGEABLE',
    mergeStateStatus: merge,
    autoMergeRequest: auto,
    statusCheckRollup: [
      { __typename: 'StatusContext', context: 'keel/gate', state: gate },
      { __typename: 'CheckRun', name: 'checks', status: 'COMPLETED', conclusion: 'FAILURE' },
    ],
  },
  runs: [
    { id: 41, name: 'Quality', status: 'completed', conclusion: 'failure' },
    { id: 42, name: 'Lint', status: 'completed', conclusion: 'success' },
  ],
});

function fixture() {
  const { dir } = fixtureRepo();
  recordSelfMerge(dir, { issue: 'BUI-1', pr: PR, sha: SHA });
  const comments = [];
  const logs = [];
  const client = { comment: async (id, body) => comments.push({ id, body }), done: async () => {}, stateType: async () => 'started' };
  const finish = () => finishSelfMerges({ repo: dir, config: { selfMergeTimeoutMinutes: 30 }, client, log: (m) => logs.push(m) });
  return { dir, comments, logs, finish };
}

for (const [name, auto] of [
  ['with auto-merge armed', { mergeMethod: 'SQUASH' }],
  ['without auto-merge', null],
])
  test(`REQ-MERGE-11 a red workflow of a certified PR ${name} is rerun once, then reported when it is red again`, async () => {
    const f = fixture();
    setGh(red({ auto }));
    assert.deepEqual(await f.finish(), []);
    assert.deepEqual(calls('run', 'rerun'), [['run', 'rerun', '41', '--failed']]);
    assert.deepEqual(f.comments, [], 'no report before the rerun has an answer');
    assert.equal(pendingSelfMerges(f.dir).length, 1);
    assert.equal(attemptedIssueIds(f.dir).has('BUI-1'), false, 'a rerun is no attempt of the issue');
    const [r] = await f.finish();
    assert.equal(r.outcome, 'mergeFailed');
    assert.match(f.comments[0].body, /check checks, workflow Quality failed again after one rerun/);
    assert.equal(calls('run', 'rerun').length, 1);
    assert.equal(pendingSelfMerges(f.dir).length, 0);
  });

test('REQ-MERGE-11 an armed PR that is not blocked, as when only an optional check is red, still waits after the rerun', async () => {
  const f = fixture();
  setGh(red({ merge: 'UNSTABLE' }));
  await f.finish();
  assert.deepEqual(await f.finish(), []);
  assert.equal(pendingSelfMerges(f.dir).length, 1);
  assert.deepEqual(f.comments, []);
});

test('REQ-MERGE-11 a red commit status, such as keel/gate, is never rerun', async () => {
  const f = fixture();
  setGh(red({ gate: 'FAILURE', auto: null }));
  const [r] = await f.finish();
  assert.equal(r.outcome, 'mergeFailed');
  assert.deepEqual(calls('run'), []);
});

test('REQ-MERGE-11 a refused rerun is logged with its reason and not tried again', async () => {
  const f = fixture();
  setGh({ ...red(), rerunExit: 1 });
  await f.finish();
  assert.ok(
    f.logs.some((l) => l.includes('could not rerun') && l.includes('run cannot be rerun')),
    f.logs.join('\n'),
  );
  const [r] = await f.finish();
  assert.equal(r.outcome, 'mergeFailed');
  assert.equal(calls('run', 'rerun').length, 1);
});
