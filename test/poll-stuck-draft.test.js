import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { poll } from '../src/poll.js';
import { fixtureRepo, g, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const GREEN = [
  { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SKIPPED' },
  { __typename: 'StatusContext', context: 'keel/gate', state: 'SUCCESS' },
];
const draft = (number, headRefName, days, statusCheckRollup = GREEN) => ({
  number,
  headRefName,
  createdAt: ago(days),
  statusCheckRollup,
  url: `https://github.com/o/r/pull/${number}`,
});

/**
 * A fake gh: `pr list --draft` prints `prs`; `pr list` for the lease prints each PR's files; `pr view <n> --json comments`
 * prints the comments `pr comment` stored. Every call is logged.
 */
function fakeGh(prs, files) {
  const bin = tmp('keel-bin-');
  const log = join(bin, 'calls.jsonl');
  const store = join(bin, 'comments.json');
  writeFileSync(store, '{}');
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
const prs = ${JSON.stringify(prs)};
const files = ${JSON.stringify(files)};
const store = JSON.parse(fs.readFileSync(${JSON.stringify(store)}, 'utf8'));
if (a[0] === 'pr' && a[1] === 'list' && a.includes('--draft')) console.log(JSON.stringify(prs));
else if (a[0] === 'pr' && a[1] === 'list') console.log(JSON.stringify(prs.map((p) => ({ number: p.number, headRefName: p.headRefName, files: (files[p.number] ?? []).map((path) => ({ path })) }))));
else if (a[0] === 'pr' && a[1] === 'view') console.log(JSON.stringify({ comments: (store[a[2]] ?? []).map((body) => ({ body })) }));
else if (a[0] === 'pr' && a[1] === 'comment') {
  store[a[2]] = [...(store[a[2]] ?? []), a[a.indexOf('--body') + 1]];
  fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(store));
}
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : [];
  return { bin, calls };
}

/** An in-memory Linear client with no open issues: it records comments and priorities. */
function memoryClient() {
  const comments = [];
  const priorities = [];
  return {
    comments,
    priorities,
    listIssues: async () => [],
    comment: async (id, body) => comments.push({ id, body }),
    setPriority: async (id, priority) => priorities.push({ id, priority }),
    review: async () => {},
    stateType: async () => 'started',
  };
}

async function pollWith(dir, gh, client, lines) {
  const old = process.env.PATH;
  process.env.PATH = `${gh.bin}:${old}`;
  try {
    return await poll({ repo: dir, project: 'x', client, config: {}, runFn: () => ({}), log: (m) => lines.push(m) });
  } finally {
    process.env.PATH = old;
  }
}

test('REQ-POLL-5 a keel draft PR green for over 2 days is flagged once on the card and the PR, naming the leased paths', async () => {
  const { dir } = fixtureRepo();
  g(dir, 'remote', 'add', 'origin', tmp('keel-remote-'));
  const failed = [...GREEN.slice(0, 2), { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }];
  const pending = [{ __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: '' }, GREEN[2]];
  const gateFailed = [...GREEN.slice(0, 2), { __typename: 'StatusContext', context: 'keel/gate', state: 'FAILURE' }];
  const gh = fakeGh(
    [
      draft(11, 'keel/T-3', 3),
      draft(12, 'keel/T-4', 1),
      draft(13, 'keel/T-5', 3, failed),
      draft(14, 'feat/mine', 5),
      draft(15, 'keel/T-6', 4, pending),
      draft(16, 'keel/T-7', 4, gateFailed),
      draft(17, 'keel/T-8', 4, GREEN.slice(0, 2)),
    ],
    { 11: ['src/a.js', 'README.md', 'src/b.js'] },
  );
  const client = memoryClient();
  const lines = [];
  await pollWith(dir, gh, client, lines);

  const text =
    'keel: PR #11 is a draft with green checks for 3 days and holds the path lease on src/a.js, src/b.js; review it and mark it ready, or close it to free the queue';
  assert.deepEqual(client.comments, [{ id: 'T-3', body: text }]);
  assert.deepEqual(client.priorities, [{ id: 'T-3', priority: 1 }]);
  const prComments = gh.calls().filter((a) => a[0] === 'pr' && a[1] === 'comment');
  assert.deepEqual(prComments, [['pr', 'comment', '11', '--body', text]]);
  assert.ok(lines.includes('waiting on review: T-3 PR #11 (3 days)'), lines.join('\n'));
  assert.ok(!lines.some((l) => /^keel: /.test(l)), 'the CLI adds the prefix, not the poll');
  const list = gh.calls().find((a) => a[0] === 'pr' && a[1] === 'list' && a.includes('--draft'));
  assert.deepEqual(list.slice(list.indexOf('--json'), list.indexOf('--json') + 2), [
    '--json',
    'number,headRefName,createdAt,statusCheckRollup,url',
  ]);
  assert.ok(list.includes('--state') && list[list.indexOf('--state') + 1] === 'open');

  // A second poll finds its own PR comment and adds nothing.
  const again = [];
  await pollWith(dir, gh, client, again);
  assert.equal(client.comments.length, 1);
  assert.equal(client.priorities.length, 1);
  assert.equal(gh.calls().filter((a) => a[0] === 'pr' && a[1] === 'comment').length, 1);
  assert.ok(!again.some((l) => l.startsWith('waiting on review')), again.join('\n'));

  for (const a of gh.calls()) {
    assert.ok(!(a[0] === 'pr' && (a[1] === 'ready' || a[1] === 'merge')), `never marks ready or merges: ${a.join(' ')}`);
  }
});

test('REQ-POLL-5 a gh failure in the draft check is logged and the poll goes on', async () => {
  const { dir } = fixtureRepo();
  g(dir, 'remote', 'add', 'origin', tmp('keel-remote-'));
  const bin = tmp('keel-bin-');
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node\nconsole.error('gh: not logged in');\nprocess.exitCode = 1;\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const client = memoryClient();
  const lines = [];
  const results = await pollWith(dir, { bin }, client, lines);
  assert.ok(
    lines.some((l) => /^draft check skipped: gh pr list failed: gh: not logged in/.test(l)),
    lines.join('\n'),
  );
  assert.deepEqual(client.comments, []);
  assert.deepEqual(results.at(-1), { outcome: 'none' });
});

test('REQ-POLL-5 a flagged PR whose comments cannot be read is not flagged again blindly', async () => {
  const { dir } = fixtureRepo();
  g(dir, 'remote', 'add', 'origin', tmp('keel-remote-'));
  const bin = tmp('keel-bin-');
  const prs = [draft(21, 'keel/T-9', 3)];
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'pr' && a[1] === 'list' && a.includes('--draft')) console.log(${JSON.stringify(JSON.stringify(prs))});
else if (a[0] === 'pr' && a[1] === 'list') console.log('[]');
else if (a[0] === 'pr' && a[1] === 'view') { console.error('HTTP 502'); process.exitCode = 1; }
else if (a[0] === 'pr' && a[1] === 'comment') { console.error('must not comment'); process.exitCode = 1; }
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  const client = memoryClient();
  const lines = [];
  await pollWith(dir, { bin }, client, lines);
  assert.deepEqual(client.comments, []);
  assert.ok(
    lines.some((l) => /^T-9: PR #21 comments not read: HTTP 502; draft not flagged this poll/.test(l)),
    lines.join('\n'),
  );
});

test('REQ-POLL-5 a failed PR comment is logged after the issue is flagged', async () => {
  const { dir } = fixtureRepo();
  g(dir, 'remote', 'add', 'origin', tmp('keel-remote-'));
  const bin = tmp('keel-bin-');
  const prs = [draft(31, 'keel/T-10', 3)];
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'pr' && a[1] === 'list' && a.includes('--draft')) console.log(${JSON.stringify(JSON.stringify(prs))});
else if (a[0] === 'pr' && a[1] === 'list') console.log('[]');
else if (a[0] === 'pr' && a[1] === 'view') console.log('{"comments":[]}');
else if (a[0] === 'pr' && a[1] === 'comment') { console.error('HTTP 403'); process.exitCode = 1; }
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  const client = memoryClient();
  const lines = [];
  await pollWith(dir, { bin }, client, lines);
  assert.equal(client.comments.length, 1);
  assert.match(client.comments[0].body, /holds the path lease on no code paths;/);
  assert.deepEqual(client.priorities, [{ id: 'T-10', priority: 1 }]);
  assert.ok(lines.includes('T-10: PR #31 comment failed: HTTP 403; the next poll flags it again'), lines.join('\n'));
  assert.ok(lines.includes('waiting on review: T-10 PR #31 (3 days)'), lines.join('\n'));
});
