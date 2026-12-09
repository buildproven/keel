import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { pendingFollowUps, recordPollAttempt } from '../src/linear.js';
import { linearHttpClient } from '../src/linear-http.js';
import { poll } from '../src/poll.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const realFetch = globalThis.fetch;
const realKey = process.env.LINEAR_API_KEY;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-human-findings-state-');
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.LINEAR_API_KEY;
  else process.env.LINEAR_API_KEY = realKey;
});

function fakeClient(listed = []) {
  const created = [];
  return {
    created,
    listIssues: async () => listed,
    comment: async () => {},
    stateType: async () => 'started',
    createIssue: async (sourceId, fields, project) => {
      created.push({ sourceId, fields, project });
      return `BUI-${500 + created.length}`;
    },
  };
}

const filing = (dir, client, extra = {}) =>
  poll({
    repo: dir,
    project: 'x',
    client,
    config: fixtureConfig({ followUpsPerDay: 5, ...extra }),
    runFn: () => assert.fail('file-only must not build'),
    fileOnly: true,
  });

test('REQ-LINEAR-62 poll takes the repo-root KEEL_FOLLOWUP, files a human: line as a no-keel card with no keel block', async () => {
  const { dir } = fixtureRepo();
  const inbox = join(dir, 'KEEL_FOLLOWUP');
  writeFileSync(
    inbox,
    [
      'human: Vercel wander-page: Git link gitlab:x/y is not buildproven — vercel-audit FAIL; relink the project in the Vercel dashboard',
      'bug: add ignores NaN — src/add.js:1',
      '',
    ].join('\n'),
  );
  const client = fakeClient();
  const r = await filing(dir, client);
  assert.deepEqual(r, []);
  assert.equal(existsSync(inbox), false, 'the inbox file is removed once queued');
  assert.equal(client.created.length, 2);
  const human = client.created.find((c) => c.fields.title.startsWith('Vercel'));
  assert.equal(human.fields.title, 'Vercel wander-page: Git link gitlab:x/y is not buildproven');
  assert.deepEqual(human.fields.labels, ['no-keel']);
  assert.equal(human.sourceId, null);
  assert.doesNotMatch(human.fields.description, /```keel/);
  assert.doesNotMatch(human.fields.description, /^Found by keel/);
  assert.match(human.fields.description, /no-keel/);
  assert.match(human.fields.description, /relink the project in the Vercel dashboard/);
  const bug = client.created.find((c) => c.fields.title === 'add ignores NaN');
  assert.equal(bug.fields.labels, undefined, 'a Keel-buildable card carries no label');
  assert.match(bug.fields.description, /```keel\nkind: bug/);
  assert.deepEqual(pendingFollowUps(dir), []);
});

test('REQ-LINEAR-62 a repo with no KEEL_FOLLOWUP file queues nothing', async () => {
  const { dir } = fixtureRepo();
  const client = fakeClient();
  assert.deepEqual(await filing(dir, client), []);
  assert.deepEqual(client.created, []);
});

test('REQ-LINEAR-62 a human item is not held by followUpOpenMax, since the loop never builds it', async () => {
  const { dir } = fixtureRepo();
  recordPollAttempt(dir, {
    issue: null,
    outcome: 'found',
    detail: [
      { kind: 'bug', title: 'a buildable bug', detail: 'b.js:1' },
      { kind: 'human', title: 'Vercel site: production lags main', detail: 'vercel-audit FAIL' },
    ],
  });
  const full = [{ id: 'BUI-1', title: 'older finding', description: 'Found by keel.\n\n## Problem', createdAt: '2026-12-01' }];
  const client = fakeClient(full);
  await filing(dir, client, { followUpOpenMax: 1 });
  assert.deepEqual(
    client.created.map((c) => c.fields.title),
    ['Vercel site: production lags main'],
  );
  assert.deepEqual(
    pendingFollowUps(dir).map((f) => f.title),
    ['a buildable bug'],
  );
});

test('REQ-LINEAR-63 createIssue with labels sends the IDs of the named labels of the issue team', async () => {
  process.env.LINEAR_API_KEY = ['lin', 'api', 'test'].join('_');
  const calls = [];
  const responses = [
    { data: { projects: { nodes: [{ id: 'proj-1', teams: { nodes: [{ id: 'team-1' }] } }] } } },
    {
      data: {
        issueLabels: {
          nodes: [
            { id: 'label-other', name: 'no-keel', team: { id: 'team-2' } },
            { id: 'label-1', name: 'No-Keel', team: null },
          ],
        },
      },
    },
    { data: { issueCreate: { success: true, issue: { identifier: 'BUI-601' } } } },
  ];
  globalThis.fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return { ok: true, json: async () => responses[calls.length - 1] };
  };
  const id = await linearHttpClient().createIssue(null, { title: 'T', description: 'D', priority: 4, labels: ['no-keel'] }, 'Keel');
  assert.equal(id, 'BUI-601');
  assert.deepEqual(calls[1].variables, { name: 'no-keel' });
  assert.deepEqual(calls[2].variables.input.labelIds, ['label-1']);
});

test('REQ-LINEAR-63 createIssue fails visibly when the team has no label of that name, and creates nothing', async () => {
  process.env.LINEAR_API_KEY = ['lin', 'api', 'test'].join('_');
  const calls = [];
  const responses = [
    { data: { projects: { nodes: [{ id: 'proj-1', teams: { nodes: [{ id: 'team-1' }] } }] } } },
    { data: { issueLabels: { nodes: [] } } },
  ];
  globalThis.fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return { ok: true, json: async () => responses[calls.length - 1] };
  };
  await assert.rejects(
    linearHttpClient().createIssue(null, { title: 'T', description: 'D', priority: 4, labels: ['no-keel'] }, 'Keel'),
    /no Linear label "no-keel"/,
  );
  assert.equal(calls.length, 2, 'no issueCreate is sent');
});
