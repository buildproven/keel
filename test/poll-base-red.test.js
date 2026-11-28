import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { cardFromIssue, latestPollRow, textPrerequisites } from '../src/linear.js';
import { poll } from '../src/poll.js';
import { fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const OUTPUT = 'AssertionError: 0 !== 2\n    at file:///repo/test/b.test.js:3:8';
const issue = (over = {}) => ({
  id: 'BUI-8',
  title: 'Add a gamepad',
  description: '- REQ-1: it shall work.',
  priority: 2,
  createdAt: '2026-09-01',
  labels: ['Bug'],
  estimate: null,
  ...over,
});
/** A run that stops `base-red` on `files` (REQ-RUN-74). */
const baseRed = (files = ['test/b.test.js']) => ({
  pass: false,
  stopped: 'base-red',
  branch: 'keel/BUI-8',
  worktree: null,
  failure: `base-red: ${files.map((f) => `\`${f}\``).join(', ')} fails on \`main\` (0123456789ab) too, outside this card.\n\n## red-proof\n${OUTPUT}`,
  baseRed: { files, output: OUTPUT, branch: 'main', base: '0123456789abcdef' },
  followUps: [],
});

/** An in-memory Linear: open issues, created issues, comments, and description edits. */
function fakeLinear(issues, { createFails = false } = {}) {
  const open = new Map(issues.map((i) => [i.id, { ...i }]));
  const closed = new Set();
  const created = [];
  const comments = [];
  let next = 100;
  return {
    open,
    closed,
    created,
    comments,
    listIssues: async () => [...open.values()].map((i) => ({ ...i })),
    stateType: async (id) => (closed.has(id) ? 'completed' : 'started'),
    comment: async (id, body) => comments.push({ id, body }),
    review: async () => {},
    setDescription: async (id, description) => {
      open.get(id).description = description;
    },
    createIssue: async (sourceId, fields, project) => {
      if (createFails) throw new Error('Linear refused the issue');
      const id = `BUI-${next++}`;
      created.push({ id, sourceId, project, ...fields });
      open.set(id, {
        id,
        title: fields.title,
        description: fields.description,
        priority: fields.priority,
        createdAt: '2026-11-28',
        labels: [],
      });
      return id;
    },
    close(id) {
      open.delete(id);
      closed.add(id);
    },
  };
}

test('REQ-POLL-1 base-red files one fix card and blocks the issue', async () => {
  const { dir } = fixtureRepo();
  const client = fakeLinear([issue()]);
  const runs = [];
  const runFn = ({ card }) => {
    runs.push(card.id);
    return card.id === 'BUI-8' ? baseRed() : { ...baseRed(), stopped: 'max-attempts', baseRed: undefined, branch: `keel/${card.id}` };
  };
  const [first] = await poll({ repo: dir, project: 'Keel', client, config: {}, runFn });
  assert.equal(first.outcome, 'deferred', 'the held issue is retried once its blocker closes');
  assert.equal(client.created.length, 1, 'one fix card');
  const fix = client.created[0];
  assert.equal(fix.title, 'Fix test/b.test.js red on main');
  assert.equal(fix.project, 'Keel');
  assert.equal(fix.sourceId, 'BUI-8');
  assert.match(fix.description, /AssertionError: 0 !== 2/, 'the failing output tail');
  assert.deepEqual(textPrerequisites({ id: fix.id, ...fix }), [], 'the fix card waits on nothing');
  const card = cardFromIssue({ id: fix.id, ...fix });
  assert.equal(card.kind, 'bug');
  assert.deepEqual(card.paths, ['test/b.test.js']);
  assert.deepEqual(card.allowEdits, ['test/b.test.js'], 'the red test file may be edited');
  const held = client.open.get('BUI-8');
  assert.deepEqual(textPrerequisites(held), [fix.id], 'the issue is blocked by the fix card');
  assert.match(held.description, /^- REQ-1: it shall work\./, 'the original text stays');
  const note = client.comments.find((c) => c.id === 'BUI-8')?.body ?? '';
  assert.match(note, new RegExp(`keel: held \\(base-red\\)[^]*Filed ${fix.id}`));
  assert.match(note, /`test\/b\.test\.js`/);
  assert.equal(latestPollRow(dir, 'BUI-8').outcome, 'deferred');

  // The next poll builds the fix card (priority 1), not the held issue; while the fix card is open the issue waits
  // (REQ-LINEAR-20, -26).
  await poll({ repo: dir, project: 'Keel', client, config: {}, runFn });
  assert.deepEqual(runs, ['BUI-8', fix.id]);
  const logs = [];
  await poll({ repo: dir, project: 'Keel', client, config: {}, runFn, log: (m) => logs.push(m) });
  assert.deepEqual(runs, ['BUI-8', fix.id], 'nothing else is built');
  assert.ok(logs.includes(`BUI-8 waits for ${fix.id}`), logs.join('\n'));
});

test('REQ-POLL-3 the held issue is picked up again once its fix card closes', async () => {
  const { dir } = fixtureRepo();
  const client = fakeLinear([issue()]);
  const runs = [];
  const runFn = ({ card }) => {
    runs.push(card.id);
    return runs.length === 1 ? baseRed() : { pass: false, stopped: 'max-attempts', branch: 'keel/BUI-8', worktree: null, failure: 'x' };
  };
  await poll({ repo: dir, project: 'Keel', client, config: {}, runFn });
  client.close(client.created[0].id);
  await poll({ repo: dir, project: 'Keel', client, config: {}, runFn });
  assert.deepEqual(runs, ['BUI-8', 'BUI-8']);
});

test('REQ-POLL-2 base-red reuses an open fix card for the same files', async () => {
  const { dir } = fixtureRepo();
  const fix = issue({ id: 'BUI-50', title: 'Fix test/b.test.js red on main', description: 'flaky', priority: 3 });
  const client = fakeLinear([issue({ priority: 1 }), fix]);
  const runFn = () => baseRed();
  const [first] = await poll({ repo: dir, project: 'Keel', client, config: {}, runFn });
  assert.equal(first.issue, 'BUI-8');
  assert.equal(first.outcome, 'deferred');
  assert.equal(client.created.length, 0, 'nothing new is filed');
  assert.deepEqual(textPrerequisites(client.open.get('BUI-8')), ['BUI-50']);
  assert.match(client.comments.find((c) => c.id === 'BUI-8').body, /BUI-50 already covers/);
});

test('REQ-POLL-2 an explicit retry of an issue already blocked by the open fix card does not mark it twice', async () => {
  const { dir } = fixtureRepo();
  const held = issue({ description: '- REQ-1: it shall work.\n\nkeel: blocked by BUI-50.' });
  const fix = issue({ id: 'BUI-50', title: 'Fix it', description: '`test/b.test.js` is red on main', priority: 3 });
  const client = fakeLinear([held, fix]);
  const [first] = await poll({ repo: dir, project: 'Keel', client, config: {}, runFn: () => baseRed(), issue: 'BUI-8' });
  assert.equal(first.outcome, 'deferred');
  assert.equal(client.created.length, 0);
  assert.equal(client.open.get('BUI-8').description, held.description, 'the description is unchanged');
});

test('REQ-POLL-2 an open issue that waits on the held issue is not reused: that would deadlock', async () => {
  const { dir } = fixtureRepo();
  const waiting = issue({ id: 'BUI-50', title: 'Tidy test/b.test.js', description: 'Needs BUI-8 first.', priority: 3 });
  const client = fakeLinear([issue({ priority: 1 }), waiting]);
  await poll({ repo: dir, project: 'Keel', client, config: {}, runFn: () => baseRed() });
  assert.equal(client.created.length, 1, 'a fix card of its own');
  assert.deepEqual(textPrerequisites(client.open.get('BUI-8')), [client.created[0].id]);
});

test('REQ-POLL-1 a fix card red on its own files fails, and files no card for itself', async () => {
  const { dir } = fixtureRepo();
  const own = issue({ title: 'Fix test/b.test.js red on main' });
  const client = fakeLinear([own]);
  const [first] = await poll({ repo: dir, project: 'Keel', client, config: {}, runFn: () => baseRed() });
  assert.equal(first.outcome, 'failed');
  assert.equal(client.created.length, 0);
  assert.deepEqual(textPrerequisites(client.open.get('BUI-8')), []);
});

test('REQ-POLL-1 several red files name the first and the count; a base red with no named file names the suite', async () => {
  const { dir } = fixtureRepo();
  const client = fakeLinear([issue()]);
  await poll({
    repo: dir,
    project: 'Keel',
    client,
    config: {},
    runFn: () => baseRed(['test/a.test.js', 'test/b.test.js', 'test/c.test.js']),
  });
  assert.equal(client.created[0].title, 'Fix test/a.test.js and 2 more red on main');
  for (const f of ['test/a.test.js', 'test/b.test.js', 'test/c.test.js']) assert.match(client.created[0].description, new RegExp(f));

  const other = fakeLinear([issue()]);
  await poll({ repo: fixtureRepo().dir, project: 'Keel', client: other, config: {}, runFn: () => baseRed([]) });
  assert.equal(other.created[0].title, 'Fix the test suite red on main');
  assert.deepEqual(textPrerequisites(other.open.get('BUI-8')), [other.created[0].id]);
});

test('REQ-POLL-1 a Linear error while filing the fix card records the issue deferred, so the next poll retries it', async () => {
  const { dir } = fixtureRepo();
  const client = fakeLinear([issue()], { createFails: true });
  await assert.rejects(poll({ repo: dir, project: 'Keel', client, config: {}, runFn: () => baseRed() }), /Linear refused the issue/);
  assert.equal(latestPollRow(dir, 'BUI-8').outcome, 'deferred');
});
