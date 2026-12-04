import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

test('REQ-POLICY-6 the full and targeted test commands isolate fixture repositories from the owner policy', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const config = JSON.parse(readFileSync('keel.json', 'utf8'));
  const fixture = 'test/allow-edits-approval.test.js';
  const commands = [pkg.scripts.test.replace('test/*.test.js', fixture), config.testFilesCommand.replace('{files}', fixture)];
  const env = { ...process.env, KEEL_PROJECT_POLICY_FILE: '/missing-owner-registry' };
  delete env.NODE_TEST_CONTEXT;
  for (const command of commands) {
    const result = spawnSync(command, {
      shell: true,
      encoding: 'utf8',
      env,
    });
    assert.equal(result.status, 0, `${command}\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /a builder blocked only for allowEdits/);
  }
});
