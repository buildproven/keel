import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { run } from '../src/run.js';
import { commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const tier = (mode) => ({ provider: 'exec', family: 'exec', model: `m-${mode}`, effort: 'low', command: ['node', FAKE, mode] });
const config = () => fixtureConfig({ tiers: [tier('good')], learnStart: false, maxAttempts: 1 });
const card = () => parseCard('# T-1: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const isAncestor = (dir, a, b) => {
  try {
    g(dir, 'merge-base', '--is-ancestor', a, b);
    return true;
  } catch {
    return false;
  }
};

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
});

/** A `keel/T-1` branch with one commit of its own and no worktree, as an earlier run leaves it once autoclean ran. */
function leftBranch() {
  const { dir, base } = fixtureRepo();
  g(dir, 'checkout', '-q', '-b', 'keel/T-1');
  const old = commit(dir, { 'old.txt': 'earlier run\n' }, 'fix(T-1): earlier run');
  g(dir, 'checkout', '-q', 'main');
  return { dir, base, old };
}

test('REQ-RUN-90 a run over a keel/<id> branch with no worktree keeps it as keel/<id>-prev-<sha> and builds from base', () => {
  const { dir, base, old } = leftBranch();
  const short = g(dir, 'rev-parse', '--short', old);
  const lines = [];
  const result = run({ repo: dir, card: card(), config: config(), log: (l) => lines.push(l) });
  assert.equal(result.pass, true, result.failure);
  assert.ok(lines.includes(`kept earlier branch keel/T-1 as keel/T-1-prev-${short}`), lines.join('\n'));
  assert.equal(g(dir, 'rev-parse', `keel/T-1-prev-${short}`), old, 'the old commit stays reachable');
  assert.equal(g(dir, 'merge-base', base, 'keel/T-1'), base, 'built from base');
  assert.ok(!isAncestor(dir, old, 'keel/T-1'), 'the new branch does not carry the earlier run');
});

test('REQ-RUN-90 a branch whose worktree directory was deleted without a prune is kept the same way', () => {
  const { dir, old } = leftBranch();
  const gone = join(tmp('keel-gone-'), 'wt');
  g(dir, 'worktree', 'add', '--quiet', gone, 'keel/T-1');
  rmSync(gone, { recursive: true, force: true }); // git still records the worktree until a prune
  const short = g(dir, 'rev-parse', '--short', old);
  const lines = [];
  const result = run({ repo: dir, card: card(), config: config(), log: (l) => lines.push(l) });
  assert.equal(result.pass, true, result.failure);
  assert.ok(lines.includes(`kept earlier branch keel/T-1 as keel/T-1-prev-${short}`), lines.join('\n'));
  assert.equal(g(dir, 'rev-parse', `keel/T-1-prev-${short}`), old);
});

test('REQ-RUN-90 a branch checked out in another worktree is not renamed and the run stops naming it', () => {
  const { dir, old } = leftBranch();
  const other = join(tmp('keel-other-'), 'wt');
  g(dir, 'worktree', 'add', '--quiet', other, 'keel/T-1');
  assert.throws(() => run({ repo: dir, card: card(), config: config() }), /keel\/T-1 is checked out in .*wt/);
  assert.equal(g(dir, 'rev-parse', 'keel/T-1'), old, 'the branch is left as it was');
  assert.equal(g(other, 'symbolic-ref', '--short', 'HEAD'), 'keel/T-1');
});

test('REQ-RUN-90 when keel/<id>-prev-<sha> already holds that commit, the run drops the duplicate name and builds', () => {
  const { dir, base, old } = leftBranch();
  const short = g(dir, 'rev-parse', '--short', old);
  g(dir, 'branch', `keel/T-1-prev-${short}`, old);
  const lines = [];
  const result = run({ repo: dir, card: card(), config: config(), log: (l) => lines.push(l) });
  assert.equal(result.pass, true, result.failure);
  assert.ok(lines.includes(`kept earlier branch keel/T-1 as keel/T-1-prev-${short}`), lines.join('\n'));
  assert.equal(g(dir, 'rev-parse', `keel/T-1-prev-${short}`), old);
  assert.equal(g(dir, 'merge-base', base, 'keel/T-1'), base);
});
