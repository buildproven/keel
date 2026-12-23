import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { beforeEach, test } from 'node:test';
import { resolveProject } from '../src/poll.js';
import { commit, fixtureRepo, tmp } from './helpers.js';

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

// BUI-2675: `keel gate --card BUI-1`, `keel check-card BUI-1` and `keel run BUI-1` blamed `poll`, a command not run.
test('REQ-LINEAR-10 the missing-project error names the command that asked', () => {
  for (const command of ['gate', 'check-card', 'run', 'poll'])
    assert.throws(
      () => resolveProject(undefined, {}, '.', command),
      (e) => e.message.startsWith(`${command} needs --project`),
    );
  assert.throws(
    () => resolveProject(undefined, {}, '.'),
    (e) => e.message.startsWith('poll needs --project'),
  );
  assert.throws(
    () => resolveProject(undefined, {}),
    (e) => e.message.startsWith('poll needs --project'),
  );
});

test('REQ-LINEAR-10 keel check-card on an issue ID in a repo without linearProject names check-card', () => {
  const { dir } = fixtureRepo();
  commit(dir, { 'keel.json': JSON.stringify({ checks: { test: 'node --test' }, testCommand: 'node --test' }) }, 'no linearProject');
  const r = spawnSync(process.execPath, [BIN, 'check-card', 'BUI-1', '--repo', dir, '--base', 'HEAD'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(r.status, 2, `a usage error: ${r.stderr}`);
  assert.match(r.stderr, /check-card needs --project <name> or "linearProject" in keel\.json/);
  assert.doesNotMatch(r.stderr, /poll needs/);
});
