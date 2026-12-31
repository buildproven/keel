import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { onlyKeelWork } from '../src/clean.js';
import { parseCard } from '../src/config.js';
import { run } from '../src/run.js';
import { commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const tier = (mode) => ({ provider: 'exec', family: 'exec', model: `m-${mode}`, effort: 'low', command: ['node', FAKE, mode] });
const usage = `console.log(JSON.stringify({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));`;
const blocker = {
  provider: 'exec',
  family: 'exec',
  model: 'm-blocker',
  effort: 'low',
  command: ['node', '-e', `require('fs').writeFileSync('KEEL_BLOCKED', 'needs a decision\\n'); ${usage}`],
};
const config = (t = tier('good')) => fixtureConfig({ tiers: [t], learnStart: false, maxAttempts: 1 });
const card = () => parseCard('# T-1: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const isAncestor = (dir, a, b) => {
  try {
    g(dir, 'merge-base', '--is-ancestor', a, b);
    return true;
  } catch {
    return false;
  }
};
const prompts = () =>
  readFileSync(process.env.KEEL_FAKE_LOG, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l).prompt);

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
});

/** A first build of T-1 on `keel/T-1`, pushed to a bare origin, with no worktree left (autoclean removed it). */
function pushedBuild() {
  const { dir, base } = fixtureRepo();
  const origin = tmp('keel-origin-');
  g(origin, 'init', '-q', '--bare');
  g(dir, 'remote', 'add', 'origin', origin);
  g(dir, 'checkout', '-q', '-b', 'keel/T-1');
  const old = commit(dir, { 'old.txt': 'first build\n' }, 'fix(T-1): first build');
  g(dir, 'push', '-q', 'origin', 'keel/T-1');
  g(dir, 'checkout', '-q', 'main');
  return { dir, base, origin, old };
}

test('REQ-RUN-103 a card built again after a pushed first build carries the pushed head, keeps base files, and pushes plainly', () => {
  const { dir, base, old } = pushedBuild();
  const short = g(dir, 'rev-parse', '--short', old);
  const lines = [];
  const result = run({ repo: dir, card: card(), config: config(), log: (l) => lines.push(l) });
  assert.equal(result.pass, true, result.failure);
  assert.ok(lines.includes(`kept earlier branch keel/T-1 as keel/T-1-prev-${short}`), lines.join('\n'));
  assert.ok(isAncestor(dir, old, 'keel/T-1'), 'the origin head is in the new branch');
  assert.ok(isAncestor(dir, base, 'keel/T-1'), 'built on the base');
  const changed = g(dir, 'diff', '--name-only', base, 'keel/T-1').split('\n').filter(Boolean);
  assert.ok(changed.length > 0, 'the second build changed files');
  assert.ok(!changed.includes('old.txt'), `only the second build's files: ${changed.join(', ')}`);
  // The carry is the first commit over the base: its tree is the base's.
  const first = g(dir, 'rev-list', '--reverse', '--first-parent', `${base}..keel/T-1`).split('\n')[0];
  assert.equal(g(dir, 'rev-parse', `${first}^{tree}`), g(dir, 'rev-parse', `${base}^{tree}`));
  assert.deepEqual(g(dir, 'rev-parse', `${first}^1`, `${first}^2`).split('\n'), [base, old]);
  // The worker is not told the first build's commits are its own to build on.
  assert.ok(!prompts()[0].includes('first build'), prompts()[0]);
  g(dir, 'push', '-q', 'origin', 'keel/T-1'); // a plain push: a fast-forward, never forced
  assert.equal(g(dir, 'rev-parse', 'origin/keel/T-1'), g(dir, 'rev-parse', 'keel/T-1'));
});

test('REQ-RUN-103 when origin keel/<id> holds a commit the kept branch lacks, the new branch does not carry it', () => {
  const { dir, base, origin, old } = pushedBuild();
  const other = tmp('keel-other-');
  g(other, 'clone', '-q', '-b', 'keel/T-1', origin, '.');
  g(other, 'config', 'user.email', 'test@example.com');
  g(other, 'config', 'user.name', 'test');
  const foreign = commit(other, { 'other.txt': 'another machine\n' }, 'fix(T-1): from another machine');
  g(other, 'push', '-q', 'origin', 'keel/T-1');
  g(dir, 'fetch', '-q', 'origin');
  const result = run({ repo: dir, card: card(), config: config() });
  assert.equal(result.pass, true, result.failure);
  assert.ok(!isAncestor(dir, foreign, 'keel/T-1'), 'the unknown origin commit is not carried');
  assert.ok(!isAncestor(dir, old, 'keel/T-1'), 'built from the base as before');
  assert.equal(g(dir, 'merge-base', base, 'keel/T-1'), base);
});

test('REQ-RUN-103 onlyKeelWork counts the carry merge as Keel work, and a commit by a person still as foreign', () => {
  const { dir } = pushedBuild();
  const result = run({ repo: dir, card: card(), config: config() });
  assert.equal(result.pass, true, result.failure);
  const wt = result.worktree;
  const before = onlyKeelWork(dir, 'keel/T-1', 'T-1');
  assert.ok(before.only.length >= 2, 'the carry merge and the build are only there');
  assert.deepEqual(before.foreign, [], 'the carry merge and the leftovers commit are Keel work');
  const human = commit(wt, { 'h.txt': 'by hand\n' }, 'fix(T-1): by hand');
  const after = onlyKeelWork(dir, 'keel/T-1', 'T-1');
  assert.deepEqual(
    after.foreign.map((c) => c.subject),
    ['fix(T-1): by hand'],
  );
  assert.ok(human.startsWith(after.foreign[0].hash));
});

test('REQ-RUN-103 a merge that changes files, or whose second parent is no earlier Keel build, is not Keel work', () => {
  const { dir, old } = pushedBuild();
  const result = run({ repo: dir, card: card(), config: config() });
  assert.equal(result.pass, true, result.failure);
  const tip = g(dir, 'rev-parse', 'keel/T-1');
  const merge = (tree, second, message) => g(dir, 'commit-tree', tree, '-p', tip, '-p', second, '-m', message);
  const foreignOf = (head) => {
    g(dir, 'update-ref', 'refs/heads/keel/T-1', head);
    return onlyKeelWork(dir, 'keel/T-1', 'T-1').foreign.map((c) => c.subject);
  };
  // Second parent is the earlier build, but the merge brings a file in.
  const changed = merge(`${old}^{tree}`, old, 'merge that changes files');
  assert.deepEqual(foreignOf(changed), ['merge that changes files']);
  // Files unchanged, but the second parent is a side branch, not an earlier Keel build.
  const side = commit(dir, { 's.txt': 'side\n' }, 'side work'); // on main, so not only on keel/T-1
  assert.deepEqual(foreignOf(merge(`${tip}^{tree}`, side, 'merge side keeping ours')), ['merge side keeping ours']);
  // The same shape with the earlier build as second parent is Keel's.
  assert.deepEqual(foreignOf(merge(`${tip}^{tree}`, old, 'carry again')), []);
});

test('REQ-RUN-103 REQ-RUN-48 a retry that frees the blocked second build still carries the pushed first build', () => {
  const { dir, base, old } = pushedBuild();
  const blocked = run({ repo: dir, card: card(), config: config(blocker) });
  assert.equal(blocked.stopped, 'blocked', blocked.failure);
  const lines = [];
  const result = run({ repo: dir, card: card(), config: config(), log: (l) => lines.push(l) });
  assert.equal(result.pass, true, result.failure);
  assert.ok(lines.includes(`removed kept worktree ${blocked.worktree} of an earlier blocked run`), lines.join('\n'));
  assert.ok(isAncestor(dir, old, 'keel/T-1'), 'the origin head is in the new branch');
  assert.ok(!g(dir, 'diff', '--name-only', base, 'keel/T-1').split('\n').includes('old.txt'));
  g(dir, 'push', '-q', 'origin', 'keel/T-1');
});

test('REQ-RUN-103 REQ-RUN-51 an auth stop right after the carry frees the worktree, and the next build carries again', () => {
  const { dir, old } = pushedBuild();
  const lines = [];
  const stopped = run({ repo: dir, card: card(), config: config(tier('auth')), log: (l) => lines.push(l) });
  assert.equal(stopped.stopped, 'auth', stopped.failure);
  assert.equal(stopped.worktree, null, lines.join('\n'));
  assert.ok(
    lines.some((l) => l.startsWith('removed empty worktree ')),
    lines.join('\n'),
  );
  const result = run({ repo: dir, card: card(), config: config() });
  assert.equal(result.pass, true, result.failure);
  assert.ok(isAncestor(dir, old, 'keel/T-1'), 'the origin head is in the new branch');
});
