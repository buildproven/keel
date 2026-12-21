import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { expectedBranch } from '../src/clean.js';
import { g, tmp } from './helpers.js';

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;
const WT = '/state/worktrees';

test('REQ-CLEAN-2 the expected branch of a worktree is the card id after its repo name and key, though the repo name holds hex', () => {
  const cases = [
    [{ path: `${WT}/app-c0ffee-abc12345-T-9`, repo: '/src/app-c0ffee' }, 'keel/T-9'],
    // a test repo's mkdtemp suffix that is all hex made clean-own-branch.test.js fail (BUI-2523 gate, 2026-12-12)
    [{ path: `${WT}/keel-clean-repo-375e39-abc12345-T-9`, repo: '/tmp/keel-clean-repo-375e39' }, 'keel/T-9'],
    [{ path: `${WT}/app-abc12345-fix-deadbeef-2`, repo: '/src/app' }, 'keel/fix-deadbeef-2'],
    [{ path: `${WT}/app-abc12345-BUI-12`, repo: '/src/app' }, 'keel/BUI-12'],
    // a checkout renamed since its worktree was made: the first 8-hex part is the key
    [{ path: `${WT}/old-name-abc12345-T-1`, repo: '/src/new-name' }, 'keel/T-1'],
  ];
  for (const [w, branch] of cases) assert.equal(expectedBranch(w), branch, w.path);
});

test('REQ-CLEAN-2 clean --force names the card branch of a detached worktree whose repo name holds a hex part', () => {
  const state = tmp('keel-clean-state-');
  const repo = join(tmp('keel-clean-'), 'app-c0ffee');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, 'config', 'user.email', 't@e.com');
  g(repo, 'config', 'user.name', 't');
  g(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.txt'), 'x');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'base');
  const wt = join(state, 'worktrees', 'app-c0ffee-abc12345-T-9');
  g(repo, 'worktree', 'add', '-q', '-b', 'keel/T-9', wt);
  g(wt, 'checkout', '-q', '--detach');
  const r = spawnSync(process.execPath, [BIN, 'clean', '--force'], {
    encoding: 'utf8',
    env: { ...process.env, KEEL_STATE_DIR: state },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /skipped \(on a detached HEAD, not keel\/T-9\)/);
});
