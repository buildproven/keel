import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { exec, git, isDirty } from './git.js';
import { stateDir } from './ledger.js';

/**
 * Every worktree keel has created under its state dir, across every repo (REQ-CLEAN-1). A parked
 * worktree is kept for inspection (REQ-RUN-5); this only lists them, it never deletes on its own.
 */
export function listParkedWorktrees() {
  const root = join(stateDir(), 'worktrees');
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return []; // No worktrees dir yet: nothing to list.
  }
  const found = [];
  for (const e of entries.filter((d) => d.isDirectory())) {
    const path = join(root, e.name);
    const commonDir = exec('git', ['rev-parse', '--git-common-dir'], path);
    if (commonDir.status !== 0) continue; // Not a git worktree (leftover junk) — leave it for a human.
    const repo = dirname(commonDir.stdout.trim());
    const branch = headBranch(path);
    found.push({ path, repo, branch, own: ownBranch(path, branch), clean: !holdsUncommitted(path) });
  }
  return found;
}

/**
 * True when a worktree holds uncommitted or untracked changes. A status git cannot read counts as dirty: the worktree is
 * kept, never discarded (REQ-CLEAN-4, REQ-LINEAR-45). A path that no longer exists holds nothing.
 */
export function holdsUncommitted(path) {
  if (!existsSync(path)) return false;
  const status = exec('git', ['status', '--porcelain'], path);
  return status.status !== 0 || status.stdout.trim() !== '';
}

/** The branch a worktree has checked out, or null when its HEAD is detached. */
const headBranch = (path) => exec('git', ['symbolic-ref', '-q', '--short', 'HEAD'], path).stdout.trim() || null;

/**
 * Keel names a card's worktree `<repo>-<key>-<card id>` and its branch `keel/<card id>` (run.js). A worktree is Keel's
 * to remove only while its HEAD is that branch: a worker can switch it to a human branch or detach it (REQ-CLEAN-2). The
 * whole card id follows the 8-hex repo key, so `keel/1` is not the branch of `…-T-1` (REQ-CLEAN-4).
 */
const ownBranch = (path, branch) =>
  branch?.startsWith('keel/') === true && new RegExp(`-[0-9a-f]{8}-${escapeRe(branch.slice(5))}$`).test(basename(path));
export const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The commits of keel/ `branch` that no other branch outside keel/* and no remote-tracking ref holds (`only`: the work
 * that exists only there), as { hash, subject, body, parents }, and those of them that are not Keel's leftovers commits for card
 * `id` and not its carry merge (REQ-RUN-103) (`foreign`). The one rule for "holds only Keel's work" that the cleanup
 * (REQ-CLEAN-3) and a retry of the card (REQ-RUN-48) share.
 */
export function onlyKeelWork(repo, branch, id) {
  const out = git(
    ['log', '--format=%h%x00%s%x00%P%x00%b%x01', `refs/heads/${branch}`, '--not', '--exclude=keel/*', '--branches', '--remotes'],
    repo,
  );
  const only = out
    .split('\x01')
    .map((r) => r.replace(/^\n/, ''))
    .filter(Boolean)
    .map((r) => {
      const [hash, subject, parents, body = ''] = r.split('\0');
      return { hash, subject, body, parents: parents.split(' ').filter(Boolean) };
    });
  return { only, foreign: only.filter((c) => !isLeftoversCommit(id, c) && !isCarryMerge(repo, id, c)) };
}

/**
 * Whether a commit is the merge `keel run` makes to carry the pushed earlier build of card `id` (REQ-RUN-103): two
 * parents, the tree of its first parent (it changes no file), and a second parent that a `keel/<id>-prev-<sha>` branch
 * or a remote-tracking `keel/<id>` holds, so it is the earlier Keel build. `parents` are full SHAs, first parent first.
 */
export function isCarryMerge(repo, id, { hash, parents }) {
  if (parents?.length !== 2) return false;
  const [tree, firstTree] = git(['rev-parse', `${hash}^{tree}`, `${parents[0]}^{tree}`], repo)
    .trim()
    .split('\n');
  if (tree !== firstTree) return false;
  const who = escapeRe(id);
  const earlier = new RegExp(`^refs/(?:heads/keel/${who}-prev-[0-9a-f]+|remotes/[^/]+/keel/${who})$`);
  return git(['for-each-ref', '--contains', parents[1], '--format=%(refname)', 'refs/heads/keel/', 'refs/remotes/'], repo)
    .split('\n')
    .some((ref) => earlier.test(ref));
}

/**
 * Whether a commit is one Keel made for card `id`'s leftovers (REQ-CLEAN-3): the old subject `chore(<id>): keel attempt
 * <n> leftovers`, or `<fix|feat|chore>(<id>): <title>` with the body line `keel attempt <n> leftovers`.
 */
export function isLeftoversCommit(id, { subject, body }) {
  const who = escapeRe(id);
  if (new RegExp(`^chore\\(${who}\\): keel attempt \\d+ leftovers$`).test(subject)) return true;
  return new RegExp(`^(?:fix|feat|chore)\\(${who}\\): .`).test(subject) && /^keel attempt \d+ leftovers$/m.test(body);
}

/**
 * The keel/ branch a listed worktree should be on, for messages (REQ-CLEAN-2): its name is `<repo>-<8-hex key>-<card
 * id>`, so the card id is what follows the owning repo's name and the key. The repo's name is read first, since it can
 * hold a hex part of its own (a mkdtemp suffix such as `-375e39`, a repo `app-c0ffee`); a name made under another repo
 * name (a renamed checkout) falls back to the first 8-hex part.
 */
export function expectedBranch({ path, repo }) {
  const name = basename(path);
  const prefix = `${basename(repo)}-`;
  const key = /^[0-9a-f]{8}-/;
  if (name.startsWith(prefix) && key.test(name.slice(prefix.length))) return `keel/${name.slice(prefix.length + 9)}`;
  return `keel/${name.replace(/^.*?-[0-9a-f]{8}-/, '')}`;
}

/**
 * Remove one parked worktree and its branch (REQ-CLEAN-2). Only a keel/ branch is ever deleted: a branch Keel did not
 * make is refused. Refuses a worktree with uncommitted tracked changes unless `force` is set, so a card's in-progress
 * fix is never silently discarded. `keepBranch` removes only the worktree: the cleanup keeps an unmerged branch
 * (REQ-CLEAN-3).
 */
export function removeParkedWorktree({ repo, path, branch, force = false, keepBranch = false }) {
  if (!branch?.startsWith('keel/')) throw new Error(`will not delete branch ${branch ?? '(none)'}: not a keel/ branch (${path})`);
  if (!force && isDirty(path)) throw new Error(`worktree has uncommitted changes: ${path} (pass force to discard)`);
  git(['worktree', 'remove', '--force', path], repo);
  if (!keepBranch) exec('git', ['branch', '-D', branch], repo);
}
