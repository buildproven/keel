import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULTS } from '../src/config.js';
import { poll, queueFollowUps } from '../src/poll.js';
import { fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

function policyFixture() {
  const { dir } = fixtureRepo({ 'src/sub.js': 'export const sub = (a, b) => b - a;\n', 'test/basic.test.js': 'ok\n' });
  const state = tmp('policy-poll-race-');
  const policy = join(state, 'policy.json');
  const url = 'https://github.com/example/product.git';
  g(dir, 'remote', 'add', 'origin', url);
  const set = (mode) => writeFileSync(policy, JSON.stringify([{ url, mode }]));
  set('finish');
  return { dir, state, policy, set };
}

async function withPolicy(f, run) {
  const old = { policy: process.env.KEEL_PROJECT_POLICY_FILE, state: process.env.KEEL_STATE_DIR };
  process.env.KEEL_PROJECT_POLICY_FILE = f.policy;
  process.env.KEEL_STATE_DIR = f.state;
  try {
    await run();
  } finally {
    for (const [key, value] of [
      ['KEEL_PROJECT_POLICY_FILE', old.policy],
      ['KEEL_STATE_DIR', old.state],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('REQ-POLICY-4 a poll checks policy again before refining an issue', async () => {
  const f = policyFixture();
  const issue = {
    id: 'BUI-1018',
    title: 'Fix the first comment',
    description: 'The first comment is wrong sometimes.',
    priority: 2,
    createdAt: '2026-09-01',
    labels: ['Feature'],
    blockedBy: [],
  };
  let refined = false;
  const client = {
    listIssues: async () => {
      f.set('parked');
      return [issue];
    },
  };
  await withPolicy(f, async () => {
    await assert.rejects(
      poll({
        repo: f.dir,
        project: 'x',
        client,
        config: fixtureConfig(),
        runFn: () => assert.fail('no build'),
        refineFn: () => {
          refined = true;
        },
      }),
      /parked/,
    );
  });
  assert.equal(refined, false);
});

test('REQ-POLICY-4 a poll checks policy again before appending a follow-up', async () => {
  const f = policyFixture();
  let appended = false;
  const description =
    'Found by keel.\n\nKeel adds later findings in `src/sub.js` to this card.\n\n## Problem\n\n- first finding\n\n## Requirements\n\n- When it runs, the code shall not.\n\n## Acceptance\n\n- [ ] A new test.\n\n```keel\nkind: bug\nsize: S\n```\n';
  const client = {
    listIssues: async () => {
      f.set('parked');
      return [{ id: 'BUI-10', title: 'card', description, createdAt: '2026-10-01', labels: [], blockedBy: [] }];
    },
    setDescription: async () => {
      appended = true;
    },
    stateType: async () => 'completed',
    comment: async () => {},
  };
  await withPolicy(f, async () => {
    queueFollowUps(f.dir, null, [{ kind: 'bug', title: 'sub is reversed', detail: 'src/sub.js:1' }], g(f.dir, 'rev-parse', 'HEAD'));
    await poll({
      repo: f.dir,
      project: 'keel',
      client,
      config: { ...DEFAULTS, followUpsPerDay: 5 },
      runFn: () => assert.fail('no build'),
      fileOnly: true,
      log: () => {},
    });
  });
  assert.equal(appended, false);
});
