import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { finishSelfMerges, recordSelfMerge } from '../src/merge.js';
import { fixtureRepo, g, tmp } from './helpers.js';

test('REQ-POLICY-4 a self-merge rechecks policy after reading pull request checks', async () => {
  const { dir } = fixtureRepo();
  const root = tmp('policy-self-merge-');
  const policy = join(root, 'policy.json');
  const url = 'https://github.com/example/parked.git';
  const sha = 'a'.repeat(40);
  g(dir, 'remote', 'add', 'origin', url);
  writeFileSync(policy, JSON.stringify([{ url, mode: 'finish' }]));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const mergeLog = join(root, 'merged');
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'pr' && args[1] === 'view') {
  fs.writeFileSync(${JSON.stringify(policy)}, JSON.stringify([{url:${JSON.stringify(url)},mode:'parked'}]));
  console.log(JSON.stringify({state:'OPEN',isDraft:false,headRefOid:${JSON.stringify(sha)},mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',statusCheckRollup:[{__typename:'StatusContext',context:'keel/gate',state:'SUCCESS'}]}));
} else if (args[0] === 'api') console.log('[]');
else if (args[0] === 'pr' && args[1] === 'merge') fs.writeFileSync(${JSON.stringify(mergeLog)}, 'merged');
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  const prior = { path: process.env.PATH, state: process.env.KEEL_STATE_DIR, policy: process.env.KEEL_PROJECT_POLICY_FILE };
  process.env.PATH = `${bin}:${prior.path}`;
  process.env.KEEL_STATE_DIR = join(root, 'state');
  process.env.KEEL_PROJECT_POLICY_FILE = policy;
  try {
    recordSelfMerge(dir, { issue: 'BUI-1', pr: 'https://example.com/pull/1', sha });
    await assert.rejects(finishSelfMerges({ repo: dir, config: { selfMergeTimeoutMinutes: 60 }, client: {}, log: () => {} }), /parked/);
    assert.equal(existsSync(mergeLog), false);
  } finally {
    process.env.PATH = prior.path;
    for (const [key, value] of [
      ['KEEL_STATE_DIR', prior.state],
      ['KEEL_PROJECT_POLICY_FILE', prior.policy],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
