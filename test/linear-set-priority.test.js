import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { linearHttpClient } from '../src/linear-http.js';

let calls;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  process.env.LINEAR_API_KEY = ['lin', 'api', 'test'].join('_');
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.LINEAR_API_KEY;
});

function stubFetch(body) {
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => body };
  };
}

test('REQ-POLL-5 setPriority sends one issueUpdate with the priority', async () => {
  stubFetch({ data: { issueUpdate: { success: true } } });
  await linearHttpClient().setPriority('T-3', 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.query, /issueUpdate\(id: \$id, input: \{ priority: \$priority \}\)/);
  assert.deepEqual(calls[0].body.variables, { id: 'T-3', priority: 1 });
});

test('REQ-POLL-5 setPriority throws when Linear does not update the issue', async () => {
  stubFetch({ data: { issueUpdate: { success: false } } });
  await assert.rejects(() => linearHttpClient().setPriority('T-3', 1), /Linear did not set the priority of T-3/);
});
