import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { checkCard } from '../src/check-card.js';
import { attemptedIssueIds } from '../src/linear.js';
import { linearHttpClient } from '../src/linear-http.js';
import { poll } from '../src/poll.js';
import { commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

// 2026-12-21: BUI-2307 (after BUI-2297), BUI-2229 and BUI-2464 were released when their prerequisite was moved to Done,
// built against a base without it, and stopped blocked (build sweep gap 1). Completed is not merged (BUI-2732).

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;
const UNMERGED_LOG = 'T-2 waits for T-1 (completed, not merged on base)';

const originalFetch = globalThis.fetch;
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-prereq-merged-state-');
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.LINEAR_API_KEY;
});

/** A fixture repo with an origin whose main is the fixture base. */
function originRepo() {
  const { dir } = fixtureRepo();
  const remote = tmp('keel-prereq-merged-remote-');
  g(remote, 'init', '-q', '--bare');
  g(dir, 'remote', 'add', 'origin', remote);
  g(dir, 'push', '-q', 'origin', 'main');
  return dir;
}

/** Land `message` on origin/main. */
function land(dir, message) {
  commit(dir, { 'src/t1.js': `export const t1 = ${JSON.stringify(message)};\n` }, message);
  g(dir, 'push', '-q', 'origin', 'main');
}

const KEEL_BLOCK = '```keel\nkind: feature\nsize: S\npaths: src/add.js\n```';
const issueOf = (id, over = {}) => ({
  id,
  title: `issue ${id}`,
  description: `- REQ-ADD-1: add shall sum.\n\n${KEEL_BLOCK}\n`,
  priority: 2,
  createdAt: '2026-12-01',
  labels: ['Feature'],
  estimate: null,
  blockedBy: [],
  ...over,
});

/** An in-memory Linear client: `issues` are the project's open issues; `states` gives other issues' state and project. */
function fakeClient(issues, states = {}) {
  return {
    comments: [],
    listIssues: async () => issues,
    async comment(id, body) {
      this.comments.push({ id, body });
    },
    review: async () => {},
    stateType: async (id) => states[id]?.state ?? 'started',
    issueState: async (id) => states[id] ?? { state: 'started', project: 'x' },
    done: async () => {},
  };
}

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

async function pollOnce(dir, client, extra = {}) {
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
    log: (m) => lines.push(m),
    ...extra,
  });
  return { results, built: build.cards.map((c) => c.id), lines };
}

const blockedByDone = (project = 'x') => issueOf('T-2', { completedBlockers: [{ id: 'T-1', project }] });

test('REQ-LINEAR-65 a card whose completed blocker no base commit names waits, and is built once T-1 lands on origin/main', async () => {
  const dir = originRepo();
  const client = fakeClient([blockedByDone()]);
  const first = await pollOnce(dir, client);
  assert.deepEqual(first.built, []);
  assert.deepEqual(first.results, [{ outcome: 'none' }]);
  assert.ok(first.lines.includes(UNMERGED_LOG), first.lines.join('\n'));
  assert.deepEqual(client.comments, [], 'a waiting card gets no comment');
  assert.equal(attemptedIssueIds(dir).has('T-2'), false, 'nor a record');
  land(dir, 'T-1: thing');
  const second = await pollOnce(dir, client);
  assert.deepEqual(second.built, ['T-2']);
  assert.ok(!second.lines.some((l) => l.startsWith('T-2 waits')), second.lines.join('\n'));
});

test('REQ-LINEAR-65 a completed blocker in another project, or in none, does not hold the card', async () => {
  for (const project of ['y', null]) {
    const dir = originRepo();
    const { built, lines } = await pollOnce(dir, fakeClient([blockedByDone(project)]));
    assert.deepEqual(built, ['T-2'], String(project));
    assert.ok(!lines.some((l) => l.startsWith('T-2 waits')), lines.join('\n'));
  }
});

test('REQ-LINEAR-65 a named prerequisite whose state cannot be read is logged and does not hold the card', async () => {
  const dir = originRepo();
  const client = fakeClient([issueOf('T-2', { description: `Needs T-1 first.\n\n- REQ-ADD-1: add shall sum.\n\n${KEEL_BLOCK}\n` })]);
  client.issueState = async () => {
    throw new Error('Entity not found');
  };
  const { built, lines } = await pollOnce(dir, client);
  assert.deepEqual(built, ['T-2']);
  assert.ok(lines.includes('prerequisite T-1 of T-2 not read: Entity not found'), lines.join('\n'));
});

test('REQ-LINEAR-65 a named prerequisite that is completed waits until merged; a canceled one does not hold the card', async () => {
  const dir = originRepo();
  const named = () => [issueOf('T-2', { description: `Needs T-1 first.\n\n- REQ-ADD-1: add shall sum.\n\n${KEEL_BLOCK}\n` })];
  const done = await pollOnce(dir, fakeClient(named(), { 'T-1': { state: 'completed', project: 'x' } }));
  assert.deepEqual(done.built, []);
  assert.ok(done.lines.includes(UNMERGED_LOG), done.lines.join('\n'));
  const canceled = await pollOnce(dir, fakeClient(named(), { 'T-1': { state: 'canceled', project: 'x' } }));
  assert.deepEqual(canceled.built, ['T-2']);
});

test('REQ-LINEAR-65 a canceled blocks relation does not hold the card, and listIssues hands completed blockers with their project', async () => {
  process.env.LINEAR_API_KEY = ['lin', 'api', 'test'].join('_');
  let query;
  globalThis.fetch = async (url, opts) => {
    query = JSON.parse(opts.body).query;
    const rel = (type, id, state, project) => ({ type, issue: { identifier: id, state: { type: state }, project } });
    const node = {
      identifier: 'T-2',
      title: 't',
      description: 'd',
      priority: 1,
      createdAt: '2026-12-01',
      estimate: null,
      labels: { nodes: [] },
      inverseRelations: {
        nodes: [
          rel('blocks', 'T-1', 'completed', { name: 'x' }),
          rel('blocks', 'T-3', 'canceled', { name: 'x' }),
          rel('blocks', 'T-4', 'completed', { name: 'y' }),
          rel('blocks', 'T-5', 'completed', null),
          rel('related', 'T-6', 'completed', { name: 'x' }),
          rel('blocks', 'T-7', 'started', { name: 'x' }),
        ],
      },
    };
    return { ok: true, json: async () => ({ data: { issues: { nodes: [node] } } }) };
  };
  const [got] = await linearHttpClient().listIssues('x');
  assert.match(query.replace(/\s+/g, ' '), /issue \{ identifier state \{ type \} project \{ name \} \}/);
  assert.deepEqual(got.blockedBy, ['T-7']);
  assert.deepEqual(got.completedBlockers, [
    { id: 'T-1', project: 'x' },
    { id: 'T-4', project: 'y' },
    { id: 'T-5', project: null },
  ]);
  // The canceled T-3 is in neither list, so a poll of that issue does not wait on it.
  const dir = originRepo();
  const { built } = await pollOnce(dir, fakeClient([{ ...issueOf('T-2'), blockedBy: [], completedBlockers: [] }]));
  assert.deepEqual(built, ['T-2']);
});

test('REQ-LINEAR-65 issueState reads a state and its project; an issue in no project has none', async () => {
  process.env.LINEAR_API_KEY = ['lin', 'api', 'test'].join('_');
  const replies = [
    { issue: { state: { type: 'completed' }, project: { name: 'x' } } },
    { issue: { state: { type: 'started' }, project: null } },
  ];
  const queries = [];
  globalThis.fetch = async (url, opts) => {
    queries.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ data: replies.shift() }) };
  };
  const client = linearHttpClient();
  assert.deepEqual(await client.issueState('T-1'), { state: 'completed', project: 'x' });
  assert.deepEqual(await client.issueState('T-9'), { state: 'started', project: null });
  assert.equal(queries[0].variables.id, 'T-1');
  assert.match(queries[0].query, /project \{ name \}/);
});

test('REQ-LINEAR-65 --issue builds a card whose completed blocker is not merged on base', async () => {
  const dir = originRepo();
  const { built } = await pollOnce(dir, fakeClient([blockedByDone()]), { issue: 'T-2' });
  assert.deepEqual(built, ['T-2']);
});

test('REQ-CARD-28 check-card <ID> warns of each prerequisite the poll waits on, and exits 0 when nothing else is wrong', async () => {
  const dir = originRepo();
  const lines = [];
  const card = issueOf('T-2', {
    blockedBy: ['T-3'],
    completedBlockers: [
      { id: 'T-1', project: 'x' },
      { id: 'T-4', project: 'y' },
    ],
  });
  const issues = async () => [card, issueOf('T-3')];
  const args = { repo: dir, base: 'origin/main', target: 'T-2', issues, project: () => 'x', issueState: async () => ({}) };
  assert.equal(await checkCard({ ...args, log: (m) => lines.push(m) }), 0, lines.join('\n'));
  assert.ok(lines.includes('check-card T-2: warning: waits for T-1: completed, not merged on base'), lines.join('\n'));
  assert.ok(lines.includes('check-card T-2: warning: waits for T-3: open'), lines.join('\n'));
  assert.ok(!lines.some((l) => l.includes('T-4')), 'a completed prerequisite of another project is not waited on');
  assert.match(lines.at(-1), /check-card T-2: pass/);
  land(dir, 'feat: thing\n\nCloses T-1');
  const after = [];
  assert.equal(await checkCard({ ...args, log: (m) => after.push(m) }), 0);
  assert.ok(!after.some((l) => l.includes('waits for T-1')), after.join('\n'));
});

test('REQ-CARD-28 keel check-card <ID> reads named prerequisites from Linear and prints the warning', () => {
  const dir = originRepo();
  commit(dir, { 'keel.json': JSON.stringify({ checks: { test: 'true' }, testCommand: 'true', linearProject: 'x' }) }, 'chore: keel');
  g(dir, 'push', '-q', 'origin', 'main');
  const stub = join(tmp('keel-prereq-merged-stub-'), 'fetch.mjs');
  const description = `Depends on T-1 and T-5.\n\n- REQ-ADD-1: add shall sum.\n\n${KEEL_BLOCK}\n`;
  const node = {
    identifier: 'T-2',
    title: 'issue T-2',
    description,
    priority: 2,
    createdAt: '2026-12-01',
    estimate: 2,
    labels: { nodes: [] },
  };
  writeFileSync(
    stub,
    `const node = ${JSON.stringify(node)};
globalThis.fetch = async (url, opts) => {
  const { query, variables } = JSON.parse(opts.body);
  const data = /issues\\(/.test(query)
    ? { issues: { nodes: [node] } }
    : { issue: variables.id === 'T-1' ? { state: { type: 'completed' }, project: { name: 'x' } } : { state: { type: 'started' }, project: { name: 'x' } } };
  return { ok: true, json: async () => ({ data }) };
};
`,
  );
  const r = spawnSync(
    process.execPath,
    ['--import', stub, BIN, 'check-card', 'T-2', '--repo', dir, '--base', 'origin/main', '--project', 'x'],
    {
      encoding: 'utf8',
      env: { ...process.env, LINEAR_API_KEY: ['lin', 'api', 'test'].join('_') },
    },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.includes('keel: check-card T-2: warning: waits for T-1: completed, not merged on base'), r.stderr);
  assert.ok(r.stderr.includes('keel: check-card T-2: warning: waits for T-5: open'), r.stderr);
});
