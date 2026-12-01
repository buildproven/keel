import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { escapeRe, expectedBranch, listParkedWorktrees, onlyKeelWork, removeParkedWorktree } from './clean.js';
import { loadConfig } from './config.js';
import { findDefaultBase, policyRef } from './defaults.js';
import { exec, git, makeRemovable } from './git.js';
import { readLedger, stateDir } from './ledger.js';
import { runHoldsLock, runLockHeld } from './run-lock.js';
import { alive } from './slots.js';

/** The longest commit subject Keel writes (REQ-RUN-7). */
const SUBJECT_MAX = 72;
const COMMIT_TYPE = { bug: 'fix', feature: 'feat', ui: 'feat' };

/**
 * The message of the commit Keel makes for a worker's leftovers (REQ-RUN-7): `<fix|feat|chore>(<id>): <card title>` by
 * the card's kind, the title cut to 72 characters in all, and the body line `keel attempt <n> leftovers` that marks it
 * as Keel's own (REQ-CLEAN-3).
 */
export function leftoversMessage(card, attempt) {
  const prefix = `${COMMIT_TYPE[card.kind] ?? 'chore'}(${card.id}): `;
  const title =
    card.title
      .replace(/\s+/g, ' ')
      .replace(new RegExp(`^${escapeRe(card.id)}:?\\s*`), '')
      .trim() || card.title.trim();
  const room = Math.max(SUBJECT_MAX - prefix.length, 1);
  const shown = title.length <= room ? title : `${title.slice(0, room - 1).trimEnd()}…`;
  return `${prefix}${shown}\n\nkeel attempt ${attempt} leftovers\n`;
}

/** Whether a commit is a leftovers commit of a card (REQ-CLEAN-3); its rule lives in clean.js with the one that uses it. */
export { isLeftoversCommit } from './clean.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
/** A ledger row's repo is the path a run was given; compare real paths (macOS /var is /private/var). */
const sameDir = (a, real) => a === real || (existsSync(a) && realpathSync(a) === real);

/**
 * The automatic cleanup (REQ-CLEAN-3..5, 9), run before each `keel poll` pass and each `keel run`: remove every parked
 * worktree that is safe and finished, report once each one that is not safe, delete keel/ branches with no worktree
 * whose work is in the default branch, and remove gate checkouts no live process owns. Returns { removed, kept,
 * branches, checkouts }.
 */
export function autoClean({ log = () => {}, now = Date.now(), tmpRoot = tmpdir() } = {}) {
  const reported = readReported(log);
  const seen = {};
  const removed = [];
  const kept = [];
  const rows = readLedger();
  const keepDays = new Map(); // repo → days, or an Error when its keel.json cannot be read
  const parked = listParkedWorktrees();
  for (const w of parked) {
    let verdict;
    try {
      verdict = judge(w, { rows, now, keepDays });
      if (verdict.remove) {
        removeParkedWorktree({ ...w, keepBranch: Boolean(verdict.keepBranch) });
        removed.push(w.path);
        log(verdict.keepBranch ? `removed ${w.path}, kept branch ${w.branch} (not merged)` : `removed ${w.path} (${verdict.why})`);
      }
    } catch (e) {
      // REQ-CLEAN-4: a failure on one worktree is reported and never stops the cleanup, the poll, or the run.
      verdict = { keep: `cleanup failed: ${e.message.split('\n')[0]}` };
    }
    if (!verdict.keep) continue;
    kept.push({ path: w.path, reason: verdict.keep });
    seen[w.path] = verdict.keep;
    if (reported[w.path] !== verdict.keep) log(`kept ${w.path}: ${verdict.keep}`);
  }
  const report = (key, reason) => {
    seen[key] = reason;
    if (reported[key] !== reason) log(`kept ${key}: ${reason}`);
  };
  const repos = [...parked.map((w) => w.repo), ...rows.map((r) => r.repo).filter(Boolean)];
  const branches = removeMergedBranches(repos, { log, report });
  writeReported(seen);
  const checkouts = removeDeadCheckouts({ tmpRoot, now, log });
  return { removed, kept, branches, checkouts };
}

/**
 * Whether one parked worktree goes (REQ-CLEAN-3), stays silently (running or young), or stays with a reason (REQ-CLEAN-4,
 * REQ-CLEAN-8).
 */
function judge(w, { rows, now, keepDays }) {
  if (!w.own) return { keep: `on ${w.branch ?? 'a detached HEAD'}, not ${expectedBranch(w.path)}` };
  const lock = join(stateDir(), 'locks', basename(w.path));
  if (runHoldsLock(lock)) return {}; // its run is in progress
  if (runLockHeld(lock)) return { keep: 'in use' }; // a keel gate runs in it (REQ-CLEAN-8)
  if (!w.clean) return { keep: 'uncommitted changes' };
  const id = w.branch.slice('keel/'.length);
  const ref = `refs/heads/${w.branch}`;
  // Commits no other branch outside keel/* and no remote-tracking ref holds: they exist only in this worktree.
  const { only, foreign } = onlyKeelWork(w.repo, w.branch, id);
  if (foreign.length) {
    return {
      keep: `commits only there that Keel did not make: ${foreign
        .slice(0, 3)
        .map((c) => `${c.hash} ${c.subject}`)
        .join('; ')}`,
    };
  }
  const repo = realpathSync(w.repo);
  const last = rows.filter((r) => r.card === id && r.at && r.repo && sameDir(r.repo, repo)).at(-1);
  const activity = last ? Date.parse(last.at) : Number(git(['log', '-1', '--format=%ct', ref], w.repo)) * 1000;
  if (now - activity < HOUR) return {}; // a run that just ended: its own poll handles it
  // Another ref holding the commits (a ship train/* branch, a pushed branch) is not a merge: when that ref goes, the
  // branch would be the only name of passed work, so it stays unless its tip is in the default branch (REQ-CLEAN-3).
  if (!only.length) return { remove: true, why: 'no commit only there', keepBranch: !inDefaultBranch(w.repo, ref) };
  if (!keepDays.has(w.repo)) {
    try {
      keepDays.set(w.repo, loadConfig(w.repo, policyRef(w.repo)).worktreeKeepDays);
    } catch (e) {
      keepDays.set(w.repo, e); // REQ-CLEAN-4: reported as the reason this worktree stays
    }
  }
  const days = keepDays.get(w.repo);
  if (days instanceof Error) return { keep: `keel.json of ${w.repo} unreadable: ${days.message.split('\n')[0]}` };
  // The commits only there are Keel's leftovers of failed attempts: the branch goes too, or it would block a retry of
  // the card (`git worktree add -b`), REQ-CLEAN-6.
  if (now - activity > days * DAY) return { remove: true, why: `Keel commits only, last activity over ${days} days ago` };
  return {};
}

/**
 * Whether `ref`'s work is in the repo's default branch (origin's, else the primary checkout's HEAD in a repo without
 * origin, REQ-CFG-2): its tip is an ancestor, or the default branch holds a commit patch-equivalent to the whole branch,
 * as `gh pr merge --squash` makes (REQ-MERGE-1, REQ-RUN-20). A squash whose diff a conflict changed is not seen, so that
 * branch is kept: the safe side. A git error throws, so the worktree is kept and reported (REQ-CLEAN-4), never guessed.
 */
function inDefaultBranch(repo, ref) {
  const base = findDefaultBase(repo) ?? 'HEAD';
  const r = exec('git', ['merge-base', '--is-ancestor', ref, base], repo);
  if (r.status === 0) return true;
  if (r.status !== 1) throw new Error(`git merge-base --is-ancestor ${ref} ${base}: ${(r.stderr || '').trim() || `exit ${r.status}`}`);
  const fork = git(['merge-base', ref, base], repo).trim();
  // One commit holding the branch's whole change, so `git cherry` can match it against a squash merge on the base.
  const squashed = git(
    ['-c', 'user.name=keel', '-c', 'user.email=keel@localhost', 'commit-tree', `${ref}^{tree}`, '-p', fork, '-m', 'squash'],
    repo,
  ).trim();
  return git(['cherry', base, squashed], repo).startsWith('-');
}

/**
 * Delete each keel/ branch that no worktree has checked out and whose work is in its repo's default branch (REQ-CLEAN-9):
 * a branch the cleanup kept as not merged (REQ-CLEAN-3) goes once its train reaches the default branch. `repos` are the
 * repos of parked worktrees and of ledger rows, each visited once; a path that is gone or no git repo has no branch to
 * delete. A branch whose card lock a live run or gate holds stays: the run may be about to check it out. A git error
 * keeps the branch and is reported once (REQ-CLEAN-4). Returns the deleted branches as `<repo>: <branch>`.
 */
function removeMergedBranches(repos, { log, report }) {
  const deleted = [];
  const visited = new Set();
  for (const dir of new Set(repos)) {
    // One spawn per distinct path, not per ledger row; two paths of one repo meet at its git dir below.
    if (!existsSync(dir)) continue; // a repo since moved or deleted: nothing to delete there
    const common = exec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], dir);
    if (common.status !== 0) continue; // not a git repo (any more): no branch to delete
    const key = realpathSync(common.stdout.trim());
    if (visited.has(key)) continue;
    visited.add(key);
    let refs;
    let checkedOut;
    try {
      refs = git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/keel/'], dir).split('\n').filter(Boolean);
      checkedOut = new Set(
        git(['worktree', 'list', '--porcelain'], dir)
          .split('\n')
          .filter((l) => l.startsWith('branch '))
          .map((l) => l.slice('branch '.length)),
      );
    } catch (e) {
      report(dir, `branch cleanup failed: ${e.message.split('\n')[0]}`); // REQ-CLEAN-4
      continue;
    }
    for (const line of refs) {
      const [sha, ref] = line.split(' ');
      if (checkedOut.has(ref)) continue; // a worktree's branch is judged with its worktree (REQ-CLEAN-3)
      const branch = ref.slice('refs/heads/'.length);
      try {
        if (cardLockHeld(branch.slice('keel/'.length))) continue;
        if (!inDefaultBranch(dir, ref)) continue;
        git(['update-ref', '-d', ref, sha], dir); // only at the tip judged: a branch moved meanwhile is not deleted
      } catch (e) {
        report(`${branch} in ${dir}`, `cleanup failed: ${e.message.split('\n')[0]}`); // REQ-CLEAN-4
        continue;
      }
      deleted.push(`${dir}: ${branch}`);
      log(`deleted branch ${branch} in ${dir} (merged into the default branch)`);
    }
  }
  return deleted;
}

/**
 * Whether a live run or gate holds the lock of card `id` in any repo (REQ-RUN-10, REQ-CLEAN-7): its lock is
 * `<stateDir>/locks/<repo>-<8-hex key>-<id>`, with entries `<lock>.run-…` and `<lock>.gate-…`.
 */
function cardLockHeld(id) {
  const dir = join(stateDir(), 'locks');
  let names;
  try {
    names = readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return false; // no locks dir yet: no run holds anything
    throw e;
  }
  const lockOf = new RegExp(`^(.+-[0-9a-f]{8}-${escapeRe(id)})(?:\\.(?:run|gate)-.*)?$`);
  return names.some((n) => {
    const m = lockOf.exec(n);
    return m !== null && runLockHeld(join(dir, m[1]));
  });
}

const reportedFile = () => join(stateDir(), 'cleanup-kept.json');

/** path → reason already reported (REQ-CLEAN-4); none yet is an empty map. A damaged file only means reporting again. */
function readReported(log) {
  let text;
  try {
    text = readFileSync(reportedFile(), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    log(`${reportedFile()} unreadable (${e.message}); reporting kept worktrees again`);
    return {};
  }
}

/** Written to a temp file and renamed into place, so a concurrent cleanup never reads half a file (REQ-CLEAN-4). */
function writeReported(seen) {
  mkdirSync(stateDir(), { recursive: true });
  const temp = `${reportedFile()}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(seen, null, 2)}\n`);
  renameSync(temp, reportedFile());
}

const CHECKOUT = /^keel-wt-(?:(\d+)-)?[A-Za-z0-9]{6}$/;

/**
 * Remove gate checkouts no live process owns (REQ-CLEAN-5): `keel-wt-<pid>-<random>` whose pid is dead, or an unnamed
 * `keel-wt-<random>` over a day old, in TMPDIR/keel.noindex and in TMPDIR itself. Only those exact directories are
 * removed, never a symlink; then `git worktree prune` runs in each repo their `.git` file names.
 */
function removeDeadCheckouts({ tmpRoot, now, log }) {
  const repos = new Set();
  let count = 0;
  for (const root of [join(tmpRoot, 'keel.noindex'), tmpRoot]) {
    let names;
    try {
      names = readdirSync(root);
    } catch (e) {
      if (e.code === 'ENOENT') continue; // no gate has run here yet
      throw e;
    }
    for (const name of names) {
      const m = CHECKOUT.exec(name);
      if (!m) continue;
      const dir = join(root, name);
      const st = lstatSync(dir, { throwIfNoEntry: false });
      // Gone already (another keel's cleanup), or a symlink or file: not a checkout to remove here.
      if (!st?.isDirectory()) continue; // a symlink or file is not a checkout Keel made
      const dead = m[1] ? !alive(Number(m[1])) : now - st.mtimeMs > DAY;
      if (!dead) continue;
      let repo;
      try {
        repo = repoOf(dir);
        makeRemovable(dir);
        rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        if (e.code === 'ENOENT') continue; // another keel's cleanup removed it meanwhile
        // REQ-CLEAN-4: one checkout that cannot be removed is reported and never stops the cleanup.
        log(`kept ${dir}: ${e.message.split('\n')[0]}`);
        continue;
      }
      count++;
      if (repo) repos.add(repo);
    }
  }
  for (const repo of repos) exec('git', ['worktree', 'prune'], repo); // a repo since moved or deleted needs no prune
  if (count) log(`removed ${count} gate checkouts no live process owns`);
  return count;
}

/** The git dir of a checkout's repo, from its `.git` file (`gitdir: <git dir>/worktrees/<name>`); null when unknown. */
function repoOf(dir) {
  let text;
  try {
    text = readFileSync(join(dir, '.git'), 'utf8');
  } catch (e) {
    if (['ENOENT', 'EISDIR'].includes(e.code)) return null; // not a linked checkout: nothing to prune
    throw e;
  }
  const gitdir = /^gitdir: (.+)$/m.exec(text)?.[1]?.trim();
  return gitdir ? dirname(dirname(gitdir)) : null; // the repo's git dir: `git worktree prune` runs there
}
