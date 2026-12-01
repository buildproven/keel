import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { autoClean } from '../src/autoclean.js';
import { onlyKeelWork } from '../src/clean.js';
import { g, tmp } from './helpers.js';

const HOUR = 3600 * 1000;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-branches-state-');
});

function repoWithBase() {
  const repo = tmp('keel-branches-repo-');
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, 'config', 'user.email', 't@e.com');
  g(repo, 'config', 'user.name', 't');
  g(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'keel.json'), JSON.stringify({ checks: { t: 'true' }, testCommand: 'true' }));
  writeFileSync(join(repo, 'a.txt'), 'x');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'base');
  return repo;
}

/** A repo with a parked Keel worktree for `cardId` on `keel/<cardId>`, as `keel run` leaves it. */
function parked(cardId) {
  const repo = repoWithBase();
  const wt = join(process.env.KEEL_STATE_DIR, 'worktrees', `${basename(repo)}-abc12345-${cardId}`);
  g(repo, 'worktree', 'add', '-q', '-b', `keel/${cardId}`, wt);
  return { repo, wt };
}

/** A keel/ branch with one commit and no worktree, as the cleanup leaves a branch it kept as not merged. */
function keptBranch(cardId) {
  const repo = repoWithBase();
  g(repo, 'checkout', '-q', '-b', `keel/${cardId}`);
  writeFileSync(join(repo, `${cardId}.txt`), cardId);
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', `fix(${cardId}): passed work`);
  g(repo, 'checkout', '-q', 'main');
  writeFileSync(
    join(process.env.KEEL_STATE_DIR, 'ledger.jsonl'),
    `${JSON.stringify({ card: cardId, repo, at: new Date(Date.now() - 2 * HOUR).toISOString() })}\n`,
  );
  return repo;
}

const branchExists = (repo, branch) => g(repo, 'branch', '--list', branch) !== '';

function pass(now = Date.now() + 2 * HOUR) {
  const lines = [];
  const result = autoClean({ log: (m) => lines.push(m), now, tmpRoot: tmp('keel-branches-tmp-') });
  return { lines, result };
}

test('REQ-CLEAN-9 a branch kept as not merged is deleted once its tip reaches the default branch', () => {
  const { repo, wt } = parked('T-1');
  writeFileSync(join(wt, 'b.txt'), 'b');
  g(wt, 'add', '-A');
  g(wt, 'commit', '-q', '-m', 'fix(T-1): passed work');
  g(repo, 'branch', 'train/1', 'keel/T-1');
  g(repo, 'update-ref', 'refs/remotes/origin/main', g(repo, 'rev-parse', 'main'));
  // The run's ledger row names the repo: once the worktree is gone, it is how the cleanup finds the branch.
  writeFileSync(
    join(process.env.KEEL_STATE_DIR, 'ledger.jsonl'),
    `${JSON.stringify({ card: 'T-1', repo, at: new Date(Date.now() - 2 * HOUR).toISOString() })}\n`,
  );
  const first = pass();
  assert.ok(first.lines.includes(`removed ${wt}, kept branch keel/T-1 (not merged)`), first.lines.join('\n'));
  assert.deepEqual(first.result.branches, []);
  assert.ok(branchExists(repo, 'keel/T-1'));

  // The train merges (fast-forward): the branch's tip is now in origin's default branch.
  g(repo, 'update-ref', 'refs/remotes/origin/main', g(repo, 'rev-parse', 'train/1'));
  g(repo, 'branch', '-D', 'train/1');
  const second = pass();
  assert.ok(second.lines.includes(`deleted branch keel/T-1 in ${repo} (merged into the default branch)`), second.lines.join('\n'));
  assert.deepEqual(second.result.branches, [`${repo}: keel/T-1`]);
  assert.ok(!branchExists(repo, 'keel/T-1'));
  assert.deepEqual(pass().lines, [], 'nothing left to report');
});

test('REQ-CLEAN-9 a branch with no worktree is deleted once its work is squash-merged into the default branch', () => {
  const repo = keptBranch('T-2');
  g(repo, 'update-ref', 'refs/remotes/origin/main', g(repo, 'rev-parse', 'main'));
  assert.deepEqual(pass().lines, [], 'not merged yet: kept, and not reported');
  assert.ok(branchExists(repo, 'keel/T-2'));

  // A squash merge: one commit on origin's main with the branch's whole change, not the branch's own commit.
  g(repo, 'merge', '-q', '--squash', 'keel/T-2');
  g(repo, 'commit', '-q', '-m', 'fix(T-2): passed work (#2)');
  g(repo, 'update-ref', 'refs/remotes/origin/main', g(repo, 'rev-parse', 'main'));
  g(repo, 'reset', '-q', '--hard', 'HEAD~1'); // the local main lags: the default branch is origin's
  const { lines } = pass();
  assert.ok(lines.includes(`deleted branch keel/T-2 in ${repo} (merged into the default branch)`), lines.join('\n'));
  assert.ok(!branchExists(repo, 'keel/T-2'));
});

test('REQ-CLEAN-9 a branch whose change the default branch holds only in part stays', () => {
  const repo = keptBranch('T-3');
  g(repo, 'checkout', '-q', 'keel/T-3');
  writeFileSync(join(repo, 'more.txt'), 'more');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'fix(T-3): more');
  g(repo, 'checkout', '-q', 'main');
  g(repo, 'checkout', '-q', 'keel/T-3~1', '--', 'T-3.txt');
  g(repo, 'commit', '-q', '-m', 'part of T-3');
  assert.deepEqual(pass().lines, []);
  assert.ok(branchExists(repo, 'keel/T-3'));
});

test('REQ-CLEAN-9 a merged branch that a worktree has checked out, or not under keel/, is never deleted by the branch pass', () => {
  const repo = keptBranch('T-4');
  const human = join(tmp('keel-branches-human-'), 'wt');
  g(repo, 'worktree', 'add', '-q', human, 'keel/T-4');
  g(repo, 'branch', 'feature/x', 'keel/T-4');
  g(repo, 'merge', '-q', '--ff-only', 'keel/T-4');
  assert.deepEqual(pass().lines, []);
  assert.ok(branchExists(repo, 'keel/T-4'), 'checked out in a worktree outside the state dir');
  assert.ok(branchExists(repo, 'feature/x'), 'not a keel/ branch');
  assert.ok(existsSync(human));
});

test('REQ-CLEAN-9 a merged branch stays while a live run or gate holds its card lock', () => {
  const repo = keptBranch('T-5');
  g(repo, 'merge', '-q', '--ff-only', 'keel/T-5');
  const locks = join(process.env.KEEL_STATE_DIR, 'locks');
  mkdirSync(locks, { recursive: true });
  const lock = join(locks, `${basename(repo)}-0123abcd-T-5`);
  for (const kind of ['run', 'gate']) {
    const entry = `${lock}.${kind}-${process.pid}-1`;
    writeFileSync(entry, '');
    assert.deepEqual(pass().lines, [], `${kind} lock held`);
    assert.ok(branchExists(repo, 'keel/T-5'));
    rmSync(entry);
  }
  writeFileSync(join(locks, `${basename(repo)}-0123abcd-T-55.run-${process.pid}-1`), ''); // another card's lock
  pass();
  assert.ok(!branchExists(repo, 'keel/T-5'), 'once no live process holds the lock, the branch goes');
});

test('REQ-CLEAN-9 ledger repos that are gone or no git repo are skipped; each repo is visited once', () => {
  const repo = keptBranch('T-6');
  g(repo, 'merge', '-q', '--ff-only', 'keel/T-6');
  const notGit = tmp('keel-branches-plain-');
  const rows = [
    { card: 'T-6', repo, at: new Date().toISOString() },
    { card: 'T-6', repo, at: new Date().toISOString() },
    { card: 'X-1', repo: join(notGit, 'gone'), at: new Date().toISOString() },
    { card: 'X-2', repo: notGit, at: new Date().toISOString() },
    { card: 'X-3', at: new Date().toISOString() },
  ];
  writeFileSync(join(process.env.KEEL_STATE_DIR, 'ledger.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const { lines, result } = pass();
  assert.deepEqual(lines, [`deleted branch keel/T-6 in ${repo} (merged into the default branch)`]);
  assert.deepEqual(result.branches, [`${repo}: keel/T-6`]);
});

test('REQ-CLEAN-9 a git error on one branch keeps it, is reported once, and never stops the cleanup', () => {
  const repo = keptBranch('T-7');
  g(repo, 'branch', 'keel/T-8', 'keel/T-7');
  g(repo, 'merge', '-q', '--ff-only', 'keel/T-7');
  // A branch ref that names a blob: git cannot judge it, so it stays.
  const blob = g(repo, 'rev-parse', 'HEAD:a.txt');
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'keel', 'T-7'), `${blob}\n`);
  const first = pass();
  assert.ok(
    first.lines.some((l) => l.startsWith(`kept keel/T-7 in ${repo}: cleanup failed: `)),
    first.lines.join('\n'),
  );
  assert.ok(first.lines.includes(`deleted branch keel/T-8 in ${repo} (merged into the default branch)`), first.lines.join('\n'));
  assert.ok(existsSync(join(repo, '.git', 'refs', 'heads', 'keel', 'T-7')));
  assert.deepEqual(pass().lines, [], 'the same reason is not reported again');
});

test('REQ-CLEAN-3 REQ-RUN-48 onlyKeelWork names the commits only a keel/ branch holds and those Keel did not make', () => {
  const { repo, wt } = parked('T-9');
  const commitIn = (dir, file, message) => {
    writeFileSync(join(dir, file), file);
    g(dir, 'add', '-A');
    g(dir, 'commit', '-q', '-m', message);
    return g(dir, 'rev-parse', '--short', 'HEAD');
  };
  assert.deepEqual(onlyKeelWork(repo, 'keel/T-9', 'T-9'), { only: [], foreign: [] }, 'tip in base: nothing only there');
  const pushed = commitIn(wt, 'p.txt', 'fix(T-9): pushed');
  g(repo, 'update-ref', 'refs/remotes/origin/keel/T-9', g(wt, 'rev-parse', 'HEAD'));
  g(repo, 'branch', 'keel/T-10', 'keel/T-9'); // another keel/ branch does not hold work
  const leftovers = commitIn(wt, 'l.txt', 'fix(T-9): a title\n\nkeel attempt 2 leftovers');
  const human = commitIn(wt, 'h.txt', 'fix(T-9): by hand');
  const { only, foreign } = onlyKeelWork(repo, 'keel/T-9', 'T-9');
  assert.deepEqual(
    only.map((c) => c.hash),
    [human, leftovers],
  );
  assert.equal(only[1].body.trim(), 'keel attempt 2 leftovers');
  assert.deepEqual(
    foreign.map((c) => `${c.hash} ${c.subject}`),
    [`${human} fix(T-9): by hand`],
  );
  assert.ok(!only.some((c) => c.hash === pushed), 'a remote-tracking ref holds it');
  assert.deepEqual(onlyKeelWork(repo, 'keel/T-9', 'T-10').foreign.length, 2, 'leftovers of another card are not Keel’s');
});
