import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { attemptedIssueIds, pollLedgerFile, recordPollAttempt } from '../src/linear.js';
import { readJsonl } from '../src/ledger.js';
import { poll } from '../src/poll.js';
import { fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-corrected-card-state-');
});

const card = (paths, text = '') => `- REQ-1: it shall be fixed.${text}\n\n\`\`\`keel\nkind: bug\npaths: ${paths}\n\`\`\`\n`;
const issue = () => ({
  id: 'BUI-1',
  title: 'the lock waits too long',
  description: card('src/**'),
  priority: 2,
  createdAt: '2026-12-01',
  labels: ['Bug'],
  estimate: null,
  blockedBy: [],
});
const fakeClient = (issues) => ({
  comments: [],
  listIssues: async () => issues,
  async comment(id, body) {
    this.comments.push({ id, body });
  },
  review: async () => {},
  stateType: async () => 'started',
});

/** Poll once with a build that stops with `result`; returns the IDs built. */
async function pollOnce(dir, client, result) {
  const ran = [];
  const runFn = ({ card: c }) => {
    ran.push(c.id);
    return { pass: false, tier: 0, attempt: 1, branch: `keel/${c.id}`, worktree: '/wt', ...result };
  };
  await poll({ repo: dir, project: 'x', client, config: {}, runFn });
  return ran;
}

for (const [name, result] of [
  ['blocked', { stopped: 'blocked', failure: 'needs src/b.js too' }],
  ['failed', { stopped: 'max-attempts', failure: 'red' }],
])
  test(`REQ-LINEAR-67 a ${name} issue whose keel block is corrected is built again, once per correction`, async () => {
    const { dir } = fixtureRepo();
    const i = issue();
    const client = fakeClient([i]);
    assert.deepEqual(await pollOnce(dir, client, result), ['BUI-1']);
    assert.equal(readJsonl(pollLedgerFile()).at(-1).outcome, name);
    assert.deepEqual(await pollOnce(dir, client, result), [], 'unchanged: not built again');
    i.description = card('src/**, lib/**');
    assert.deepEqual(await pollOnce(dir, client, result), ['BUI-1'], 'corrected: built again');
    assert.deepEqual(await pollOnce(dir, client, result), [], 'the new block is the recorded one now');
  });

test('REQ-LINEAR-67 text outside the keel block, or only its white space, does not make a blocked issue run again', async () => {
  const { dir } = fixtureRepo();
  const i = issue();
  const client = fakeClient([i]);
  const blocked = { stopped: 'blocked', failure: 'needs src/b.js too' };
  await pollOnce(dir, client, blocked);
  i.description = `${card('src/**', '\n- When it runs, it shall also log.').replace('kind: bug\n', 'kind:  bug\n\n')}\nkeel: noted.\n`;
  assert.deepEqual(await pollOnce(dir, client, blocked), []);
});

test('REQ-LINEAR-67 a stop recorded before this rule, with no keel block in its row, stays attempted', async () => {
  const { dir } = fixtureRepo();
  recordPollAttempt(dir, { issue: 'BUI-1', outcome: 'blocked' });
  assert.deepEqual(await pollOnce(dir, fakeClient([issue()]), { stopped: 'blocked', failure: 'x' }), []);
  assert.ok(attemptedIssueIds(dir).has('BUI-1'));
});
