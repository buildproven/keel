import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chain } from '../src/chain.js';
import { fixtureRepo, g, tmp } from './helpers.js';

test('REQ-POLICY-4 a chain does not ship after its project is parked', async () => {
  const { dir } = fixtureRepo();
  const root = tmp('policy-chain-');
  const policy = join(root, 'policy.json');
  const url = 'https://github.com/example/project.git';
  g(dir, 'remote', 'add', 'origin', url);
  writeFileSync(policy, JSON.stringify([{ url, mode: 'finish' }]));
  const previous = process.env.KEEL_PROJECT_POLICY_FILE;
  process.env.KEEL_PROJECT_POLICY_FILE = policy;
  let shipped = false;
  try {
    await assert.rejects(
      chain({
        repo: dir,
        steps: [{ id: 'BUI-1' }],
        runCard: async () => {
          writeFileSync(policy, JSON.stringify([{ url, mode: 'parked' }]));
          return { code: 0, signal: null, output: 'keel: BUI-1: inReview\n' };
        },
        ship: async () => {
          shipped = true;
          return { code: 0 };
        },
        memory: () => 90,
        log: () => {},
        stateFile: join(root, 'chain.json'),
      }),
      /parked/,
    );
    assert.equal(shipped, false);
  } finally {
    if (previous === undefined) delete process.env.KEEL_PROJECT_POLICY_FILE;
    else process.env.KEEL_PROJECT_POLICY_FILE = previous;
  }
});
