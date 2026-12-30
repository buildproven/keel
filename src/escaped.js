import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exec, git } from './git.js';
import { stateDir } from './ledger.js';

const DAY_MS = 86400000;
const FIX = /^fix(\([^)]*\))?!?:/i;
const LINEAR_ID = /^[A-Z]+-\d+$/;

/** `git patch-id --stable` over a patch text: one "<patch-id> <commit>" line per commit in it. */
function patchIds(patch, cwd) {
  const r = spawnSync('git', ['patch-id', '--stable'], { cwd, input: patch, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`git patch-id failed: ${(r.stderr ?? r.error?.message ?? '').trim()}`);
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split(' '));
}

/** The branch merges land on: origin's default branch when the repo has one, else the checked-out HEAD. */
export function defaultRef(repo) {
  const r = exec('git', ['rev-parse', '--abbrev-ref', 'origin/HEAD'], repo);
  return r.status === 0 ? r.stdout.trim() : 'HEAD';
}

/** Origin's default (else HEAD), then each other remote's HEAD or main as last fetched (REQ-LED-6, REQ-LED-21). */
export function defaultRefs(repo) {
  const remotes = git(['remote'], repo)
    .split('\n')
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  const primaryRef = defaultRef(repo);
  const primary = {
    remote: primaryRef === 'HEAD' ? null : 'origin',
    ref: primaryRef,
    exists: true,
    label: remotes.length ? (primaryRef === 'HEAD' ? 'HEAD' : 'origin') : null,
  };
  const others = remotes
    .filter((remote) => remote !== 'origin')
    .map((remote) => {
      const head = exec('git', ['rev-parse', '--abbrev-ref', `${remote}/HEAD`], repo);
      const ref = head.status === 0 ? head.stdout.trim() : `${remote}/main`;
      const resolved = exec('git', ['rev-parse', '--verify', `${ref}^{commit}`], repo);
      return { remote, ref, exists: resolved.status === 0, label: remote };
    });
  return [primary, ...others];
}

/** Rows before REQ-LED-6 carry no base; the gate receipt for the same card and head has it. */
function receiptBase(card, head) {
  const dir = join(stateDir(), 'receipts');
  if (!existsSync(dir)) return null;
  const file = readdirSync(dir).find((f) => f.startsWith(`${card}-${head}-`));
  return file ? (JSON.parse(readFileSync(join(dir, file), 'utf8')).base ?? null) : null;
}

const filesCache = new Map();
/**
 * Files a commit changed, as `{ path, old }` (`old` is the parent's path, which differs for a rename); cached, since
 * every baseline commit re-reads the same later fixes (REQ-LED-8).
 */
const filesOf = (sha, repo) => {
  const key = `${repo}\0${sha}`;
  if (!filesCache.has(key)) filesCache.set(key, changedBy(sha, repo));
  return filesCache.get(key);
};

/** `diff-tree -M` so a renamed file is one change from its old path, not a delete of every old line (REQ-LED-10). */
function changedBy(sha, repo) {
  const fields = git(['diff-tree', '--no-commit-id', '--name-status', '-M', '-r', '-z', '--root', sha], repo).split('\0');
  const files = [];
  for (let i = 0; i + 1 < fields.length && fields[i];) {
    const status = fields[i];
    if (status.startsWith('R')) {
      // `-M` without `-C` reports renames only, never copies.
      files.push({ path: fields[i + 2], old: fields[i + 1] });
      i += 3;
    } else {
      files.push({ path: fields[i + 1], old: fields[i + 1] });
      i += 2;
    }
  }
  return files;
}

export function mainCommits(repo, ref, since) {
  return git(['log', '--no-merges', `--since=${since}`, '--format=%H%x00%cI%x00%s', ref], repo)
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [sha, at, subject] = l.split('\0');
      return { sha, at, subject };
    })
    .reverse(); // oldest first
}

// Lockfiles change with every dependency fix; sharing one is no evidence the earlier change was defective (REQ-LED-6).
// By shape, not a list of managers (REQ-LED-10): `*.lock` (yarn, Cargo, poetry, uv, Gemfile, flake, Podfile, mix, …),
// `*.lockb`, `*.lockfile` (Gradle), `*[.-]lock.{json,yaml,yml,hcl}` (npm, pnpm, NuGet, conda-lock, Terraform), and the
// lockfiles named otherwise.
const LOCKFILE =
  /(^|\/)([^/]*\.lock|[^/]*\.lockb|[^/]*\.lockfile|[^/]*[.-]lock\.(json|ya?ml|hcl)|npm-shrinkwrap\.json|go\.sum|Package\.resolved|Cartfile\.resolved|gems\.locked|cabal\.project\.freeze)$/;

// Prose and requirements lists: an edit there is not a defect in the earlier change (REQ-LED-10).
const DOC = /\.(md|txt|rst)$/i;
const attributable = (f) => !LOCKFILE.test(f) && !DOC.test(f);

const lineCount = (text) => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

/**
 * Per file a fix commit changed: the commits that wrote the old-side lines it modifies or deletes, by `git blame` at
 * its parent (REQ-LED-10). A pure insertion counts against the lines on either side of it, since it lands inside
 * their code. Files new in the fix have no old lines; doc, requirements, and lock files (by their path at the parent)
 * are not blamed at all. Blame follows renames, so a line keeps its author's commit under a new path. A file the fix
 * renames is diffed and blamed from its old path, so a rename alone changes no line; it is reported under its new path.
 */
function ownersOf(sha, repo) {
  const owners = {};
  // Blamed lines are the parent's, so the old path decides: code renamed to a doc name still had code lines changed.
  for (const { path: file, old: oldPath } of filesOf(sha, repo).filter(({ old }) => attributable(old))) {
    const old = exec('git', ['cat-file', 'blob', `${sha}^:${oldPath}`], repo);
    if (old.status !== 0) continue; // added by the fix
    const n = lineCount(old.stdout);
    const ranges = [];
    // `-M` over both paths pairs a rename, so hunks are against the old file. git() makes pathspecs literal (REQ-GATE-5).
    const paths = oldPath === file ? [file] : [oldPath, file];
    const diff = git(['diff', '-M', '-U0', '--no-color', '--no-ext-diff', `${sha}^`, sha, '--', ...paths], repo);
    for (const h of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)) {
      const start = Number(h[1]);
      const count = h[2] === undefined ? 1 : Number(h[2]);
      const [from, to] = count ? [start, start + count - 1] : [Math.max(1, start), Math.min(n, start + 1)];
      if (from <= to) ranges.push('-L', `${from},${to}`);
    }
    if (!ranges.length) continue;
    const blame = git(['blame', '--porcelain', ...ranges, `${sha}^`, '--', oldPath], repo);
    owners[file] = [...new Set([...blame.matchAll(/^([0-9a-f]{40}|[0-9a-f]{64}) \d+ \d+/gm)].map((m) => m[1]))];
  }
  return owners;
}

const OWNERS_RULE = 2;
const ownersCache = new Map();
const unwritable = new Set(); // state dirs already reported as unwritable
/**
 * `ownersOf`, cached in memory and in `<stateDir>/blame/<repo hash>/<sha>.json` (REQ-LED-11): a commit never changes,
 * so its answer holds for every later report, and the baseline re-reads the same fixes for every earlier commit.
 */
function cachedOwners(sha, repo) {
  // The rule's version is in the key, so answers cached under an older rule (before renames and lockfile shapes,
  // REQ-LED-10) are not reused.
  const repoKey = createHash('sha256')
    .update(`${OWNERS_RULE}\0${realpathSync(repo)}`)
    .digest('hex')
    .slice(0, 16);
  const key = `${repoKey}\0${sha}`;
  if (ownersCache.has(key)) return ownersCache.get(key);
  const dir = join(stateDir(), 'blame', repoKey);
  const file = join(dir, `${sha}.json`);
  let owners;
  if (existsSync(file)) owners = JSON.parse(readFileSync(file, 'utf8'));
  else {
    owners = ownersOf(sha, repo);
    try {
      mkdirSync(dir, { recursive: true });
      const partial = `${file}.${process.pid}.tmp`;
      writeFileSync(partial, JSON.stringify(owners));
      renameSync(partial, file); // a concurrent report never reads a half-written file
    } catch (err) {
      // REQ-LED-11: the cache only saves time; an unwritable state dir is reported once and the report still answers.
      if (!unwritable.has(stateDir())) process.stderr.write(`keel: blame cache not written (${err.message})\n`);
      unwritable.add(stateDir());
    }
  }
  ownersCache.set(key, owners);
  return owners;
}

/**
 * What later went wrong with `commits[index]` within `windowDays` (REQ-LED-6, REQ-LED-8, REQ-LED-10): `fix:` commits
 * that modify or delete lines it wrote (doc, requirements, and lock files left out), and reverts that name it (git's
 * default subject, or the post-deploy workflow's, REQ-LED-7).
 */
export function laterFailures(commits, index, repo, windowDays = 30) {
  const change = commits[index];
  const until = Date.parse(change.at) + windowDays * DAY_MS;
  const later = commits.slice(index + 1).filter((c) => Date.parse(c.at) <= until);
  // A change that wrote only docs or lockfiles (by the path it wrote) owns no attributable line.
  const candidates = !filesOf(change.sha, repo).some(({ path }) => attributable(path))
    ? []
    : later
        .filter((c) => FIX.test(c.subject))
        .map((c) => {
          const owners = cachedOwners(c.sha, repo);
          return { ...c, files: Object.keys(owners).filter((f) => owners[f].includes(change.sha)) };
        })
        .filter((c) => c.files.length);
  const reverts = later
    .filter((c) => /^revert/i.test(c.subject))
    .filter((c) => c.subject.includes(change.sha.slice(0, 7)) || c.subject.includes(`"${change.subject}"`));
  return { candidates, reverts };
}

const hasCommit = (sha, repo) => exec('git', ['cat-file', '-e', `${sha}^{commit}`], repo).status === 0;

const reported = new Set();
/**
 * The skipped-receipts line, printed once per distinct count so `--dora --value` does not repeat it (REQ-LED-7,
 * REQ-LED-8), to `out` (stdout unless the caller gives a sink, REQ-REPORT-12).
 */
function reportUnreadable(count, out) {
  if (!count) return;
  const line = `skipped ${count} receipts whose commits git no longer has`;
  if (reported.has(line)) return;
  reported.add(line);
  out.write(`${line}\n`);
}

/**
 * Escaped-defect candidates for judging value (REQ-LED-6, REQ-LED-8). A Keel change counts as merged when a commit on
 * the default branch has the same patch identity as base..head (a clean squash) or, for a Linear-style card ID,
 * names the ID in its subject. A candidate is a later `fix:` commit within `windowDays` of the merge that modifies or
 * deletes lines the merge wrote (REQ-LED-10); a revert that names the merge always counts. Each merge commit counts
 * once, for the earliest accepted run that landed in it. `out` takes the skipped-receipts line (REQ-REPORT-12).
 */
export function escapedDefects(rows, { windowDays = 30, out = process.stdout } = {}) {
  const runs = new Map();
  // A run counts at its last passing row: a findings turn moves the accepted head past the attempt's (REQ-RUN-38).
  const accepted = new Map();
  for (const r of rows) if (r.attemptPass && r.head) accepted.set(r.run ?? `${r.repo}\0${r.head}`, r);
  for (const r of accepted.values()) if (!runs.has(`${r.repo}\0${r.head}`)) runs.set(`${r.repo}\0${r.head}`, r);
  const merged = [];
  const notFound = [];
  let unreadable = 0; // receipts whose head or base commit git no longer has
  const byRepo = new Map();
  // Earliest first, so when two accepted runs of a card land as one merge, the merge counts once, from its first run.
  const ordered = [...runs.values()].sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  for (const r of ordered) byRepo.set(r.repo, [...(byRepo.get(r.repo) ?? []), r]);
  const counted = new Set(); // repo + merge commit
  for (const [repo, repoRuns] of byRepo) {
    if (typeof repo !== 'string' || !existsSync(repo)) {
      // Rows from before REQ-LINEAR-9 carry no repo.
      for (const r of repoRuns) notFound.push({ card: r.card, repo, reason: repo ? 'repo missing' : 'repo unknown' });
      continue;
    }
    // A merge never precedes its run; reading history from a day before the oldest run keeps big repos fast.
    const since = new Date(Math.min(...repoRuns.map((r) => Date.parse(r.at))) - DAY_MS).toISOString();
    const refs = defaultRefs(repo);
    const histories = new Map();
    const historyFor = ({ remote, ref, exists }) => {
      if (!exists) return null;
      if (!histories.has(ref)) {
        const commits = mainCommits(repo, ref, since);
        const log = git(['log', '-p', '--no-merges', `--since=${since}`, '--format=commit %H', ref], repo);
        histories.set(ref, { remote, ref, commits, idOf: new Map(patchIds(log, repo).map(([id, sha]) => [sha, id])) });
      }
      return histories.get(ref);
    };
    for (const r of repoRuns) {
      const base = r.base ?? receiptBase(r.card, r.head);
      if (!base) {
        notFound.push({ card: r.card, repo, reason: 'base unknown' });
        continue;
      }
      // A deleted branch's commits are garbage-collected after a squash merge; one stale receipt must not stop the report.
      // Without them only the patch-identity match is lost: a Linear-style ID in the merge subject still finds the merge.
      const commitsKept = [base, r.head].every((sha) => hasCommit(sha, repo));
      const named = LINEAR_ID.test(r.card) ? new RegExp(`\\b${r.card}\\b`) : null;
      if (!commitsKept && !named) {
        unreadable++;
        notFound.push({ card: r.card, repo, reason: 'commit gone (garbage-collected)' }); // REQ-LED-6: listed, never dropped
        continue;
      }
      const target = commitsKept ? patchIds(`commit ${r.head}\n${git(['diff', base, r.head], repo)}`, repo)[0]?.[0] : null;
      let found;
      for (const candidate of refs) {
        const history = historyFor(candidate);
        if (!history) continue;
        const index = history.commits.findIndex((c) => history.idOf.get(c.sha) === target || named?.test(c.subject));
        if (index !== -1) {
          found = { ...history, index };
          break;
        }
      }
      if (!found) {
        const labels = refs.map((candidate) => candidate.label).filter(Boolean);
        const onlyRemotes = refs.filter((candidate) => candidate.label).every((candidate) => candidate.remote);
        const looked = labels.length ? ` (looked at ${onlyRemotes ? 'remotes' : 'refs'}: ${labels.join(', ')})` : '';
        if (!commitsKept) unreadable++;
        const gone = commitsKept ? '' : `commit gone (garbage-collected) and no merge names ${r.card}; `;
        notFound.push({ card: r.card, repo, reason: `${gone}not on the default branch${looked}` });
        continue;
      }
      const merge = found.commits[found.index];
      if (counted.has(`${repo}\0${merge.sha}`)) continue;
      counted.add(`${repo}\0${merge.sha}`);
      const { candidates, reverts } = laterFailures(found.commits, found.index, repo, windowDays);
      merged.push({
        card: r.card,
        run: r.run,
        repo,
        ref: found.ref,
        mergeSha: merge.sha,
        mergedAt: merge.at,
        candidates,
        reverts,
      });
    }
  }
  reportUnreadable(unreadable, out);
  return { merged, notFound, unreadable };
}

export function formatEscaped({ merged, notFound }) {
  const short = (sha) => sha.slice(0, 7);
  const day = (at) => at.slice(0, 10);
  const lines = [];
  for (const m of merged) {
    const from = `${m.card} merged ${short(m.mergeSha)} ${day(m.mergedAt)} →`;
    for (const c of m.candidates)
      lines.push(`${from} fix ${short(c.sha)} ${day(c.at)} ${JSON.stringify(c.subject)} (${c.files.join(', ')})`);
    for (const c of m.reverts) lines.push(`${from} revert ${short(c.sha)} ${day(c.at)} ${JSON.stringify(c.subject)}`);
  }
  for (const n of notFound) lines.push(`${n.card}: ${n.reason}${n.repo ? ` (${n.repo})` : ''}`);
  const count = merged.filter((m) => m.candidates.length || m.reverts.length).length;
  lines.push(
    `merged ${merged.length}; not found on the default branch ${notFound.length}; later fixed on the same lines or reverted ${count}`,
  );
  return lines.join('\n');
}
