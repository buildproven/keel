import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULTS } from '../src/config.js';
import { LINEAR_ISSUE_LIMIT, LINEAR_WARN_AT } from '../src/doctor.js';
import { pendingFollowUps, recordPollAttempt } from '../src/linear.js';
import { linearHttpClient } from '../src/linear-http.js';
import { poll, pollExitCode } from '../src/poll.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-hold-limit-state-');
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.LINEAR_API_KEY;
});

/** A Linear fake whose workspace holds `open` unarchived issues; each created issue adds one. */
function fakeClient(open) {
  const created = [];
  return {
    created,
    listIssues: async () => [],
    comment: async () => {},
    stateType: async () => 'started',
    capacity: async () => ({ open: open + created.length, teams: [] }),
    createIssue: async (sourceId, fields) => {
      created.push({ sourceId, fields });
      return `BUI-${100 + created.length}`;
    },
  };
}

async function fileQueued(open) {
  const { dir } = fixtureRepo();
  const titles = ['finding one', 'finding two'];
  recordPollAttempt(dir, { issue: null, outcome: 'found', detail: titles.map((title) => ({ kind: 'bug', title, detail: 'a.js:1' })) });
  const client = fakeClient(open);
  const logs = [];
  // The default config: followUpHoldAt is not set, so DEFAULTS decides.
  const results = await poll({
    repo: dir,
    project: 'x',
    client,
    config: fixtureConfig(),
    runFn: () => assert.fail('file-only must not build'),
    fileOnly: true,
    capacityFn: () => client.capacity(),
    log: (l) => logs.push(l),
  });
  return { dir, client, logs, results };
}

test('REQ-LINEAR-60 the default hold is 200', async () => {
  assert.equal(DEFAULTS.followUpHoldAt, 200);
  assert.equal(DEFAULTS.followUpHoldAt, LINEAR_WARN_AT, 'the hold and the keel doctor WARN line agree');
  assert.equal(LINEAR_ISSUE_LIMIT - LINEAR_WARN_AT, 50);

  const room = await fileQueued(100);
  assert.equal(room.client.created.length, 2, room.logs.join('\n'));
  assert.deepEqual(pendingFollowUps(room.dir), []);
  assert.ok(!room.logs.some((l) => /follow-ups held/.test(l)), room.logs.join('\n'));

  const full = await fileQueued(200);
  assert.deepEqual(full.client.created, []);
  assert.equal(pollExitCode(full.results), 0, 'a hold is not an error');
  assert.ok(
    full.logs.includes('follow-ups held: 200 unarchived issues >= 200 (followUpHoldAt); 2 wait in the queue'),
    full.logs.join('\n'),
  );
  assert.equal(pendingFollowUps(full.dir).length, 2);
});

test('REQ-LINEAR-61 Duplicate-state issues are archived', async () => {
  process.env.LINEAR_API_KEY = ['lin', 'api', 'test'].join('_');
  const calls = [];
  const responses = [
    { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'u1', identifier: 'BUI-2222' }] } } },
    { data: { issueArchive: { success: true } } },
  ];
  globalThis.fetch = async (_url, opts) => {
    calls.push(JSON.parse(opts.body));
    return { ok: true, json: async () => responses[calls.length - 1] };
  };
  assert.deepEqual(await linearHttpClient().archiveClosed(), ['BUI-2222']);
  assert.deepEqual(calls[0].variables.filter, { state: { type: { in: ['completed', 'canceled', 'duplicate'] } } });
});
