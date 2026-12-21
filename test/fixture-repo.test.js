import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUGGY, fixtureRepo, tmp, write } from './helpers.js';

test('REQ-TRACE-7 a commit in a fixture repo starts no background git maintenance', () => {
  // A file set of its own, so this process builds the template here and the test sees the config it was built with.
  const { dir } = fixtureRepo({ ...BUGGY, 'trace-7.txt': 'x\n' });
  write(dir, { 'b.txt': 'y\n' });
  const trace = join(tmp('keel-trace-7-'), 'git-trace.txt');
  const git = (...args) => execFileSync('git', args, { cwd: dir, env: { ...process.env, GIT_TRACE: trace }, encoding: 'utf8' });
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  assert.equal(git('config', '--get', 'maintenance.auto').trim(), 'false');
  assert.doesNotMatch(readFileSync(trace, 'utf8'), /run_command: git maintenance/);
});
