import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureRepo, g, tmp } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/keel.js', import.meta.url));

test('REQ-POLICY-1 a parked project is refused before automatic cleanup and fetch for all build commands', () => {
  const { dir } = fixtureRepo();
  const url = 'https://github.com/example/parked.git';
  g(dir, 'remote', 'add', 'origin', url);
  const root = tmp('policy-cli-');
  const policy = join(root, 'repos.json');
  writeFileSync(policy, JSON.stringify([{ url, mode: 'parked' }]));
  const scratch = join(root, 'keel.noindex', 'keel-wt-999999-abcdef');
  mkdirSync(scratch, { recursive: true });
  const env = { ...process.env, TMPDIR: root, KEEL_STATE_DIR: join(root, 'state'), KEEL_PROJECT_POLICY_FILE: policy };
  for (const args of [
    ['run', '/dev/null', '--repo', dir],
    ['run', 'BUI-99', '--repo', dir],
    ['poll', '--repo', dir],
    ['chain', dir, 'BUI-99'],
  ]) {
    const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, /project policy.*parked/);
    assert.ok(existsSync(scratch), 'auto-clean must not run before the policy check');
    assert.doesNotMatch(r.stderr, /fetch|removed.*checkout/);
  }
});
