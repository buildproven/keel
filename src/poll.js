import { holdsUncommitted, removeParkedWorktree } from './clean.js';
import { exec, isDirty, mergedCommit, revParse, showFile, withTempWorktree } from './git.js';
import { ALREADY_SATISFIED, verifyDone } from './done.js';
import { judgeCard, uncoveredTraceability } from './check-card.js';
import {
  attemptedIssueIds,
  cardFromIssue,
  correctedSinceStop,
  filedToday,
  keelBlock,
  latestPollRow,
  mapsToCard,
  notKeelIssueIds,
  notKeelReason,
  pendingFollowUps,
  pickIssue,
  prerequisiteWaits,
  recordPollAttempt,
  skippedIssueIds,
  textPrerequisites,
  titleKey,
  UNMERGED,
} from './linear.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builderText, loadConfig } from './config.js';
import { branchCard } from './defaults.js';
import { keelGateRequired } from './doctor.js';
import { cardLease, describeConflicts, leasedFiles, openBranchFiles } from './lease.js';
import { readLedger, spentToday, stateDir } from './ledger.js';
import { finishSelfMerges, pendingSelfMerges, recordSelfMerge } from './merge.js';
import { REFINED_HEADING, refineIssue, refineReason } from './refine.js';
import { networkFailure } from './network.js';
import { redMain } from './nightly.js';
import { nodeBin } from './node-bin.js';
import { nextReset, ownerPlanLimits, planLine, readPlan, reservedProviders, savePlan } from './plan.js';
import { run, takeFollowUps } from './run.js';
import { LOCKED, acquireRunLock } from './run-lock.js';
import { locksAny, matchesAny } from './scan.js';
import { GATE_CONTEXT, gateDescription, gateState, postGateStatus } from './status.js';
import { UsageError } from './usage.js';

// Stops caused by a provider, not by the card or the code (REQ-LINEAR-19).
const TRANSIENT_STOPS = new Set(['quota', 'review-unavailable']);
// Stops the next poll retries: the provider stops, a gate failure whose only tiers left are reserved (REQ-LINEAR-51), and
// a base red outside the card, which waits for its fix card (REQ-POLL-1).
const DEFERRED_STOPS = new Set([...TRANSIENT_STOPS, 'reserved', 'base-red']);

/**
 * Exit code of `keel poll` and `keel run <ISSUE-ID>` (REQ-RUN-20): 1 when a run failed, was blocked,
 * lost its PR, or its auto-merge call or a self-merge (REQ-MERGE-3) failed, or a Dependabot gate could not run or
 * report (REQ-LINEAR-53, REQ-LINEAR-54); 3 when budget, a provider, a path lease
 * (REQ-LEASE-3), or a path missing on base (REQ-LINEAR-44) deferred work; else 0.
 */
export function pollExitCode(results) {
  if (
    results.some(
      (r) =>
        ['failed', 'blocked', 'needsHuman', 'prFailed', 'followUpsFailed', 'mergeFailed', 'closeFailed', 'dependabotFailed'].includes(
          r.outcome,
        ) || r.result?.merge?.state === 'failed',
    )
  )
    return 1;
  return results.some((r) => ['budget', 'plan', 'deferred', 'leased'].includes(r.outcome)) ? 3 : 0;
}

const trim = (s, n = 4000) => (s && s.length > n ? `…${s.slice(-n)}` : s);

function passedComment({ tier, attempt, branch, pr, merge }) {
  const prLine = `${pr?.ok ? `\nPR: ${pr.out}` : ''}${merge && merge.state !== 'auto' ? `\nAuto-merge ${merge.state}: ${merge.reason}` : ''}`;
  return `keel: passed on tier ${tier}, attempt ${attempt}. Branch: \`${branch}\`.${prLine}\nMoved to review: check the diff, open or merge the PR (\`Closes <ID>\`), then this closes.`;
}

function failedComment({ stopped, failure, worktree }) {
  return `keel: stopped (${stopped}) after all attempts.\n\n${trim(failure) ?? '(no failure detail)'}\n\nWorktree kept at ${worktree}.`;
}

/** REQ-LINEAR-51: the first failure line names the stage and the reserved tiers, so a long summary is cut after it. */
function reservedComment({ failure, worktree }) {
  const [head, ...rest] = String(failure ?? '(no failure detail)').split('\n');
  const kept = worktree ? `\n\nWorktree kept at ${worktree}.` : '';
  return `keel: deferred (reserved): the build failed, and every stronger tier is held back by its plan reserve. The next poll retries it.\n\n${head}${rest.length ? `\n${trim(rest.join('\n'))}` : ''}${kept}`;
}

function blockedComment({ failure, worktree }) {
  return `keel: the worker reported the card blocked, so no stronger model was tried (REQ-RUN-13).\n\n${trim(failure)}\n\nFix the card or the repo, then retry with \`keel poll --issue <ID>\`. Worktree kept at ${worktree}. After an edit of the card's keel block, the next poll builds it again by itself (REQ-LINEAR-67).`;
}

/** The comment that closes an issue proven already done (REQ-LINEAR-30): the worker's claim and the evidence that held. */
function doneComment({ evidence, checks, baseSha }, { failure, branch }) {
  return `keel: already done, closed without a build. Evidence: ${evidence.join('; ')}; checks green on base ${baseSha.slice(0, 12)}: ${checks.join(', ') || '(none configured)'}.\n\nThe worker said:\n${trim(failure, 1500)}\n\nKeel's empty branch \`${branch}\` is not needed; remove it with \`keel clean\`.`;
}

/**
 * Move an issue proven done to Done, then post `comment` (REQ-LINEAR-30). Done comes first, so a failed move never
 * leaves a "closed" comment on an open issue: Keel says instead that it stays open, and the error goes on.
 */
async function closeDone(client, id, comment) {
  try {
    await client.done(id);
  } catch (e) {
    // No network, no comment either: the poll stops (REQ-LINEAR-40) with the issue left open.
    if (networkFailure(e)) throw e;
    // The failed move stays the error: a comment that fails too is added to it, never put in its place.
    await client
      .comment(
        id,
        `keel: the evidence that this issue is already done held, but keel could not move it to Done (${e.message}), so it stays open. Close it by hand, or retry with \`keel poll --issue ${id}\`.`,
      )
      .catch((c) => {
        throw new Error(`${e.message}; the comment that says the issue stays open failed too: ${c.message}`, { cause: e });
      });
    throw e;
  }
  await client.comment(id, comment);
}

/** The test globs that cover the repo's test files at `ref`, each adding files the earlier ones miss (REQ-LINEAR-22). */
function testPathsAt(repo, ref, config) {
  const r = exec('git', ['ls-tree', '-r', '-z', '--name-only', ref], repo);
  if (r.status !== 0) return [];
  const tests = r.stdout.split('\0').filter((p) => p && matchesAny(p, config.testGlobs));
  const kept = [];
  for (const glob of config.testGlobs) if (tests.some((p) => matchesAny(p, [glob]) && !matchesAny(p, kept))) kept.push(glob);
  return kept;
}

/** How many of the latest merged Keel cards that added a test are read for the files they all changed (REQ-LINEAR-43). */
const CARDS_READ = 20;
// The subject of a merged Keel card on the default branch (REQ-LINEAR-43): the PR title `<ID>: <title>`, the single
// commit a squash keeps (`chore(<ID>): keel attempt <n> leftovers`, or `<fix|feat|chore>(<ID>): <title>` whose body holds
// the line `keel attempt <n> leftovers`), or a merge commit of the branch `keel/<ID>`.
const KEEL_CARD =
  /^(?:[A-Z][A-Z0-9]*-\d+: |chore\([A-Z][A-Z0-9]*-\d+\): keel attempt \d+ leftovers\b|Merge .*\bkeel\/[A-Z][A-Z0-9]*-\d+\b)/;
const LEFTOVERS_SUBJECT = /^(?:fix|feat|chore)\([A-Z][A-Z0-9]*-\d+\): ./;
const LEFTOVERS_BODY = /^keel attempt \d+ leftovers$/m;
const isKeelCard = (subject, body) => KEEL_CARD.test(subject) || (LEFTOVERS_SUBJECT.test(subject) && LEFTOVERS_BODY.test(body));

// git-side filters for KEEL_CARD subjects, so the log holds only candidate cards (`--grep` reads every message line;
// KEEL_CARD then checks the subject).
const KEEL_GREPS = [
  '^[A-Z][A-Z0-9]*-[0-9]+: ',
  '^chore\\([A-Z][A-Z0-9]*-[0-9]+\\): keel attempt',
  '^keel attempt [0-9]+ leftovers$',
  '^Merge .*keel/[A-Z][A-Z0-9]*-[0-9]+',
];
/** The last testCompanionsAt answer: history at a commit never changes, so a filing pass reads it once (REQ-LINEAR-43). */
let companionsCache = { key: null, files: null };

/**
 * The files at `base` that each of the last CARDS_READ merged Keel cards that added a test also changed, such as a
 * generated traceability file or a test list (REQ-LINEAR-43), sorted. One such card is not a pattern: fewer than two
 * give none. Each card is the change from its commit's first parent, so a merge commit counts as its whole branch. One
 * `git log` reads every candidate card with its files; the answer is kept per repo, base commit, and test globs.
 */
function testCompanionsAt(repo, base, config) {
  const key = [resolve(repo), revParse(base, repo), ...config.testGlobs].join('\0');
  if (companionsCache.key === key) return companionsCache.files;
  const args = ['log', '--first-parent', '--diff-merges=first-parent', '--no-renames', '--name-status', '-z', '-E'];
  const log = exec(
    'git',
    [...args, ...KEEL_GREPS.map((re) => `--grep=${re}`), '--format=%x01%P%x00%s%x00%b', '--end-of-options', base],
    repo,
  );
  if (log.status !== 0) throw new Error(`git log ${base} failed: ${log.stderr.trim()}`);
  let common = null;
  let cards = 0;
  for (const record of log.stdout.split('\x01').slice(1)) {
    if (cards >= CARDS_READ) break;
    // A record: parents, NUL, subject, NUL, body, NUL, then a newline and `status NUL path NUL` pairs.
    const [parents, subject, body, ...rest] = record.split('\0');
    if (!parents || !isKeelCard(subject, body)) continue;
    const files = [];
    for (let i = 0; i + 1 < rest.length; i += 2) files.push({ status: rest[i].trim(), path: rest[i + 1] });
    if (!files.some((f) => f.status === 'A' && matchesAny(f.path, config.testGlobs))) continue;
    const paths = new Set(files.map((f) => f.path));
    common = common === null ? paths : new Set([...common].filter((p) => paths.has(p)));
    cards++;
  }
  const atBase = cards < 2 ? null : filesAt(repo, base);
  const files = atBase ? [...common].filter((p) => atBase.has(p)).sort() : [];
  companionsCache = { key, files };
  return files;
}

/** One EARS requirement for a finding (REQ-LINEAR-22): "When …, the … shall …". */
function earsLine(f, path) {
  const what = f.title.trim().replace(/\.$/, '');
  const where = path ? `the code in \`${path}\`` : 'the code';
  if (f.kind === 'feature') return `When this change is in, ${where} shall provide: ${what}.`;
  if (f.kind === 'chore') return `When this change is in, the project shall have: ${what}, with behavior unchanged.`;
  return `When the case this finding describes runs, ${where} shall no longer show this problem: ${what}.`;
}

/**
 * The description of a found-work issue (REQ-LINEAR-22): a card in the skills/cards format the loop can build without a
 * refine turn (REQ-LINEAR-32). Context names the source issue, commit, and PR; Problem quotes the cited line
 * (REQ-LINEAR-27); one EARS requirement; an acceptance checkbox naming the proving test; a keel block with kind, size S,
 * and paths. A finding on a file the gate locks also names that file in `allowEdits`, and says the edit must keep every
 * check (REQ-LINEAR-29).
 */
/** The path a queued finding cites (REQ-LINEAR-22, -27), or null. */
const findingPath = (f, repo, base) => f.cite?.path ?? citation(f, filesAt(repo, base))?.path ?? null;

/** The line that names the file whose later findings Keel appends to a findings card (REQ-LINEAR-38). */
const appendMarker = (path) => `Keel adds later findings in \`${path}\` to this card.`;

/** One finding as a `## Problem` bullet: the title, the detail, and the quoted cited line when stored (REQ-LINEAR-27). */
const problemItem = (f) =>
  `- ${f.title}${f.detail ? ` (${f.detail})` : ''}${f.cite?.text ? `\n\n\`${f.cite.path}:${f.cite.line}\` reads:\n\n> ${f.cite.text}` : ''}`;

/**
 * `origin` names the repo the finding was found in when the card is filed for another repo (REQ-LINEAR-48), so its
 * source, commit, and PR are read there, not in the repo that builds the card.
 */
function followUpText(source, f, config, repo, base, origin = null) {
  const path = findingPath(f, repo, base);
  const locked = path && locksAny(path, config.verificationPaths) ? path : null;
  // A bug or feature finding cited in a test file is fixed in that test, so no red proof can fail on base (REQ-LINEAR-29):
  // it is filed as a chore that may edit the test (nightstack BUI-2588, BUI-2595, 2026-12-14..16).
  const inTest = Boolean(path) && ['bug', 'feature'].includes(f.kind) && matchesAny(path, config.testGlobs);
  const kind = inTest ? 'chore' : f.kind;
  const commit = f.found?.commit ?? f.cite?.ref ?? null;
  const pr = f.found?.pr ?? null;
  const seen = [commit && `commit ${commit.slice(0, 12)}${origin ? ` of ${origin}` : ''}`, pr && `PR ${pr}`].filter(Boolean).join(', ');
  const context = [
    `Found by keel${source ? ` while building ${source}` : ''}${origin ? ` in ${origin}` : ''}.`,
    `Keel ${source ? 'found this outside that card' : 'found this in a review of merged work'}, so it was filed, not fixed${seen ? `; seen at ${seen}` : ''}.`,
    ...(path ? [appendMarker(path)] : []),
  ];
  const acceptance = inTest
    ? `\`${path}\` checks what the finding names and passes; no assertion is removed or weakened.`
    : f.kind === 'chore'
      ? 'New tests in a new test file prove the requirement; no existing test file changes.'
      : 'A new test that fails before the change and passes after it proves the requirement.';
  const dir = path?.includes('/') ? `${path.slice(0, path.lastIndexOf('/'))}/**` : path;
  const paths = path ? [dir, ...testPathsAt(repo, base, config).filter((g) => g !== dir), '**/*.md'] : [];
  // A fix may change any file the finding names, not only the cited one (REQ-LINEAR-56).
  const named = path ? namedPathsAt(f, filesAt(repo, base)).filter((p) => !matchesAny(p, paths)) : [];
  paths.push(...named);
  // A follow-up proves its fix with a new test, so it may change what every test-adding card changed (REQ-LINEAR-43).
  const companions = paths.length ? testCompanionsAt(repo, base, config).filter((p) => !matchesAny(p, paths)) : [];
  paths.push(...companions);
  // A new test must be mapped in the repo's traceability file, which the build then regenerates (REQ-LINEAR-56).
  const trace = paths.length ? uncoveredTraceability(repo, revParse(base, repo), { kind: f.kind, paths, allowEdits: [] }) : [];
  paths.push(...trace);
  const allowEdits = [
    ...new Set(
      [locked, inTest ? path : null, ...[...named, ...companions, ...trace].filter((p) => locksAny(p, config.verificationPaths))].filter(
        Boolean,
      ),
    ),
  ];
  const block = [
    `kind: ${kind}`,
    'size: S',
    ...(paths.length ? [`paths: ${paths.join(', ')}`] : []),
    ...(allowEdits.length ? [`allowEdits: ${allowEdits.join(', ')}`] : []),
  ];
  // Every locked file a finding unlocks carries the guard, a named one as much as the cited one (REQ-LINEAR-29, -56).
  const unlocked = [...new Set([locked, ...named.filter((p) => locksAny(p, config.verificationPaths))].filter(Boolean))];
  const lockNote = unlocked.length
    ? `\n\nThe fix edits ${unlocked.map((p) => `\`${p}\``).join(', ')}, ${unlocked.length > 1 ? 'files' : 'a file'} the gate locks because ${unlocked.length > 1 ? 'they define' : 'it defines'} what passing means; \`allowEdits\` allows ${unlocked.length > 1 ? 'those edits' : 'that edit'}. The edit must not remove or weaken any check, job, or test step.`
    : '';
  const testNote = inTest
    ? `\n\nThe fix is in \`${path}\` itself, so no red proof can fail on base: the card is a chore, and \`allowEdits\` allows the edit of that test.`
    : '';
  return (
    [
      context.join('\n'),
      `## Problem\n\n${problemItem(f)}`,
      `## Requirements\n\n- ${earsLine(f, path)}${lockNote}${testNote}`,
      `## Acceptance\n\n- [ ] ${acceptance}`,
      `\`\`\`keel\n${block.join('\n')}\n\`\`\``,
    ].join('\n\n') + '\n'
  );
}

/** The label that keeps an issue out of the loop (REQ-LINEAR-62): Keel files the card, a human does the work. */
const NO_KEEL = 'no-keel';

/**
 * A `human` finding as a card for a person (REQ-LINEAR-62): the context and the problem, with no keel block, EARS lines,
 * or `Found by keel` start, so neither the loop nor the followUpOpenMax count takes it for Keel-buildable work.
 */
function humanText(source, f) {
  const seen = f.found?.commit ? `; seen at commit ${f.found.commit.slice(0, 12)}` : '';
  return (
    [
      `Human work keel filed${source ? ` while building ${source}` : ' from a check outside Keel'}${seen}. It carries the \`${NO_KEEL}\` label, so Keel does not build it; close it when done.`,
      `## Problem\n\n${problemItem(f)}`,
    ].join('\n\n') + '\n'
  );
}

// A token in a finding's text that may name a repo file: path segments, with a `/` or an extension (REQ-LINEAR-56).
const PATH_TOKEN = /(?<![\w./@-])(?:[\w@.-]+\/)*[\w@-][\w@.-]*(?![\w@/-])/g;

/** The files in `files` that the finding's title and detail name, in order of first mention (REQ-LINEAR-56). */
function namedPathsAt(f, files) {
  const found = new Set();
  for (const text of [f.detail, f.title])
    for (const m of (text ?? '').matchAll(PATH_TOKEN)) {
      const token = m[0].replace(/\.+$/, '');
      if (/[./]/.test(token) && files.has(token)) found.add(token);
    }
  return [...found];
}

// A `path:line` citation in a finding (REQ-LINEAR-27): a path with a `/` or `.`, not inside a longer token, and a line
// number no letter or digit follows (a closing `_` of Markdown emphasis may).
const CITE = /(?<![\w./@-])((?:[\w@.-]+\/)*[\w@-][\w@.-]*):(\d+)(?![\dA-Za-z])/g;
const CITE_SPAN = 300; // how many characters before `:line`, on its line, a cited path may span

/**
 * The first `path:line` a finding cites in its detail, then its title, or null. Text cannot tell where a path starts
 * when it holds spaces or sits in quotes or emphasis (`medium .github/workflows/quality gate.yml:3`,
 * `__init__ file.py:3_`), so the longest text ending right before `:line` on that line that is one of `files` (the
 * paths in the commit the finding is about) is the path; with no such file, the token before `:line` is.
 */
function citation(f, files = new Set()) {
  for (const text of [f.detail, f.title])
    for (const m of (text ?? '').matchAll(CITE)) {
      if (!/[./]/.test(m[1]) || m[1].endsWith('.')) continue;
      const end = m.index + m[1].length;
      let path = m[1];
      for (let i = Math.max(text.lastIndexOf('\n', end) + 1, end - CITE_SPAN); i < end; i++)
        if (files.has(text.slice(i, end))) {
          path = text.slice(i, end);
          break;
        }
      // `keel src/gate.js:95` names Keel as the repo the path is in (REQ-LINEAR-48).
      return { path, line: Number(m[2]), named: KEEL_NAMED.test(text.slice(0, end - path.length)) };
    }
  return null;
}

// The word `keel` right before a cited path, as in `keel src/gate.js:95` (REQ-LINEAR-48).
const KEEL_NAMED = /(?:^|[^\w-])keel\s+$/i;

/** Every file path at `ref`, for `citation`. */
function filesAt(repo, ref) {
  const r = exec('git', ['ls-tree', '-r', '-z', '--name-only', '--end-of-options', ref], repo);
  if (r.status !== 0) throw new Error(`git ls-tree ${ref} failed: ${r.stderr.trim()}`);
  return new Set(r.stdout.split('\0').filter(Boolean));
}

/** The trimmed text of each line of `path` at `ref`, or null when the path or ref is not there. */
function linesAt(repo, ref, path) {
  if (exec('git', ['cat-file', '-e', `${ref}^{commit}`], repo).status !== 0) return null;
  const text = showFile(ref, path, repo);
  return text === null ? null : text.split('\n').map((l) => l.trim());
}

/**
 * Whether line `line` of `path` at `ref` was there at `fork` (REQ-LINEAR-27): `git blame` over `fork..ref` marks it
 * `boundary` when no commit after `fork` added it. The occurrence counts, not the text: a duplicate the branch added
 * of an older line is the branch's. Porcelain output does not change with the user's diff settings; no ignored revs.
 */
function lineFrom(repo, fork, ref, path, line) {
  // `git blame X..X` blames HEAD instead, so a cited commit already on base (an audit) is its own fork: the line is there.
  if (revParse(ref, repo) === fork) return true;
  const b = exec('git', ['blame', '--porcelain', '--ignore-revs-file=', '-L', `${line},${line}`, `${fork}..${ref}`, '--', path], repo);
  if (b.status !== 0) throw new Error(`git blame ${fork}..${ref} -- ${path} failed: ${b.stderr.trim()}`);
  return /^boundary$/m.test(b.stdout);
}

/**
 * Why a queued finding no longer applies on `base` (REQ-LINEAR-27), or null. Only a line that was there before the
 * finding's own work (at the merge base of its commit and `base`) can go stale: then the file must still exist on
 * `base` and still hold the cited line. A line the finding's unmerged branch added is never judged stale.
 */
function staleReason(repo, base, cite) {
  if (!cite?.text) return null;
  const fork = exec('git', ['merge-base', cite.ref, base], repo);
  if (fork.status !== 0) return null;
  if (!lineFrom(repo, fork.stdout.trim(), cite.ref, cite.path, cite.line)) return null;
  const now = linesAt(repo, base, cite.path);
  if (now === null) return `${cite.path} no longer exists on ${base}`;
  return now.includes(cite.text) ? null : `${cite.path}:${cite.line} no longer reads "${cite.text.slice(0, 120)}" on ${base}`;
}

/** A findings card takes appends up to this many findings, so it stays one card of size S or M (REQ-LINEAR-38). */
const FINDINGS_PER_CARD = 5;
/** States of a card that takes appends: never `started`, where a builder may hold it (REQ-LINEAR-38). */
const APPEND_STATES = ['backlog', 'unstarted', 'triage'];
const PROBLEM = /\n## Problem\n\n[\s\S]*?(?=\n\n## Requirements\n)/;
const REQUIREMENTS = /\n## Requirements\n\n[\s\S]*?(?=\n\n## Acceptance\n)/;

/** The `kind:` of a description's keel block, or null (REQ-LINEAR-38). */
const cardKind = (description) => /```keel\n(?:[^`]*\n)?kind:\s*(\w+)/.exec(description ?? '')?.[1] ?? null;

/**
 * `description` with finding `f` on `path` appended (REQ-LINEAR-38): its bullet at the end of `## Problem`, its EARS
 * line at the end of `## Requirements`; null when a section is missing or the card holds FINDINGS_PER_CARD findings.
 */
function appendFinding(description, f, path) {
  const problem = PROBLEM.exec(description);
  if (!problem || !REQUIREMENTS.test(description)) return null;
  if (problem[0].split('\n').filter((l) => l.startsWith('- ')).length >= FINDINGS_PER_CARD) return null;
  const at = problem.index + problem[0].length;
  const d = `${description.slice(0, at)}\n${problemItem(f)}${description.slice(at)}`;
  const reqs = REQUIREMENTS.exec(d);
  const end = reqs.index + reqs[0].length;
  return `${d.slice(0, end)}\n- ${earsLine(f, path)}${d.slice(end)}`;
}

/**
 * Archive the workspace's closed issues (REQ-LINEAR-39), so they stop counting toward Linear's Free-plan limit.
 * Returns the poll results to add: none, or one `followUpsFailed` when Linear failed, so the poll exits 1 and goes on.
 */
async function archiveClosed(archiveFn, log) {
  if (!archiveFn) return [];
  try {
    const ids = await archiveFn();
    if (ids.length) log(`archived ${ids.length} closed issue(s): ${ids.join(', ')}`);
    return [];
  } catch (e) {
    // An unreachable network stops the poll (REQ-LINEAR-40): every later Linear call would fail the same way.
    if (networkFailure(e)) throw e;
    // Every other Linear error here is logged and fails the poll, never stops it (REQ-LINEAR-39).
    log(`closed issues not archived: ${e.message}`);
    return [{ outcome: 'followUpsFailed', detail: `closed issues not archived: ${e.message}` }];
  }
}

// An unbuilt Keel follow-up: a review note (`run.js`) or an audit finding (`audit.js`) in a not-started state (REQ-LINEAR-57).
const FOLLOW_UP_TITLE = /^(Review:|Audit #)/;
const UNBUILT = new Set(['backlog', 'unstarted', 'triage']);
const DAY_MS = 24 * 60 * 60 * 1000;

/** Why open `issue` is stale at `now` (REQ-LINEAR-57), or null when it stays open. */
function idleReason(issue, config, now) {
  if (config.staleSkipProjects.includes(issue.project)) return null;
  if (issue.stateType === 'started' && issue.openPr) return null;
  const days = Math.floor((now - Date.parse(issue.updatedAt)) / DAY_MS);
  const followUp = FOLLOW_UP_TITLE.test(issue.title) && UNBUILT.has(issue.stateType);
  if (followUp && config.followUpStaleDays > 0 && days >= config.followUpStaleDays)
    return `an unbuilt follow-up with no activity for ${days} days (followUpStaleDays ${config.followUpStaleDays})`;
  if (config.staleDays > 0 && days >= config.staleDays) return `no activity for ${days} days (staleDays ${config.staleDays})`;
  return null;
}

/**
 * Cancel the workspace's stale open issues (REQ-LINEAR-57), each after a comment that gives the reason, so open issues
 * cannot pile up past `followUpHoldAt`. A client without `staleIssues` and `cancel` (a test fake of other behavior)
 * cancels nothing. Returns the poll results to add: none, or one `followUpsFailed` when Linear failed, so the poll
 * exits 1 and goes on; an issue that fails does not stop the others.
 */
async function cancelStale(client, config, log) {
  const ages = [config.staleDays, config.followUpStaleDays].filter((d) => d > 0);
  if (!client.staleIssues || !client.cancel || !ages.length) return [];
  const errors = [];
  const canceled = [];
  try {
    const now = Date.now();
    for (const issue of await client.staleIssues(Math.min(...ages))) {
      const reason = idleReason(issue, config, now);
      if (!reason) continue;
      try {
        await client.comment(
          issue.id,
          `keel: canceled as stale: ${reason}. Reopen this issue if the work is still needed; to keep a project's issues open, add it to \`staleSkipProjects\` in keel.json.`,
        );
        await client.cancel(issue.id);
        canceled.push(issue.id);
      } catch (e) {
        if (networkFailure(e)) throw e; // REQ-LINEAR-40
        errors.push(`stale issue ${issue.id} not canceled: ${e.message}`);
      }
    }
  } catch (e) {
    // An unreachable network stops the poll (REQ-LINEAR-40): every later Linear call would fail the same way.
    if (networkFailure(e)) throw e;
    // Every other Linear error here is logged and fails the poll, never stops it (REQ-LINEAR-57).
    errors.push(`stale issues not canceled: ${e.message}`);
  }
  if (canceled.length) log(`canceled ${canceled.length} stale issue(s): ${canceled.join(', ')}`);
  for (const e of errors) log(e);
  return errors.map((detail) => ({ outcome: 'followUpsFailed', detail }));
}

/** Keel's install root: the checkout this code runs from (REQ-LINEAR-48). */
export const KEEL_ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Keel's own repo, config, files, and Linear project (REQ-LINEAR-48): `root` must be the top of a git checkout whose
 * keel.json at HEAD names `linearProject`; else `{ why }`, the reason a finding on Keel's code cannot be filed there.
 */
function keelHome(root) {
  const top = exec('git', ['rev-parse', '--show-toplevel'], root);
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(root)) return { why: `${root} is not a git checkout` };
  // A checkout without keel.json names no project; a keel.json that does not load is Keel's own error, so it shows.
  if (showFile('HEAD', 'keel.json', root) === null) return { why: `${root} has no keel.json, so no "linearProject"` };
  const config = loadConfig(root, 'HEAD');
  if (!config.linearProject) return { why: `the keel.json of ${root} has no "linearProject"` };
  return { repo: root, config, project: config.linearProject, files: filesAt(root, 'HEAD') };
}

/**
 * Where queued finding `f` goes when it cites Keel's own code rather than the built repo's (REQ-LINEAR-48): Keel's home
 * (`keelHome`), `{ why }` when it names `keel` but Keel's home is unknown, or null for the polled project. A finding
 * cites Keel's code when it names `keel` before the path, or when the path is in neither the repo at `base` nor the
 * finding's own commit but is in Keel's checkout. A poll of Keel's own project routes nothing. `home` reads Keel's home.
 */
function keelRoute(f, atBase, repo, project, home) {
  const c = citation(f, atBase);
  if (!c || (!c.named && (f.cite || atBase.has(c.path)))) return null;
  const h = home();
  if (h.why) return c.named ? h : null;
  if (h.project === project) return null;
  if (c.named) return h;
  if (!h.files.has(c.path)) return null;
  const commit = f.found?.commit;
  return commit && exec('git', ['cat-file', '-e', `${commit}:${c.path}`], repo).status === 0 ? null : h;
}

/** Linear's answer to a comment on an archived (or deleted) issue (REQ-LINEAR-49). */
const ARCHIVED = /\bEntity not found: Issue\b/;

/** A found item whose title an issue closed this many days ago has is done or was declined (REQ-LINEAR-22). */
const DUP_CLOSED_DAYS = 30;

/**
 * File queued found work as Low issues in the same project (REQ-LINEAR-22), or Keel's own for a finding on Keel's code
 * (REQ-LINEAR-48), oldest first: a title an open issue already
 * has is marked `dup`; at followUpsPerDay for this repo today the rest waits in the queue for a later poll. Each item
 * leaves the queue when its issue is created, marked `dup`, or failed FILE_TRIES times. At followUpHoldAt unarchived
 * issues in the workspace, nothing more is filed and the rest waits, logged and recorded as `held` (REQ-LINEAR-37); an
 * unreadable count is a filing error that counts no try. Filed issues are not attempts,
 * so the loop builds them. A Linear error never stops a poll: it returns `{ error }`, and the poll reports it.
 */
async function fileFollowUps(args) {
  const { repo, config, log } = args;
  if (!pendingFollowUps(repo, FILE_TRIES).length || !(config.followUpsPerDay > 0)) return {};
  // Two polls of one repo would each read the open titles before the other files, and file every item twice
  // (REQ-LINEAR-59): one pass files at a time; the other skips filing, and a later poll files what is left.
  let release;
  try {
    release = acquireRunLock(followUpFilingLock(repo));
  } catch (e) {
    if (e.code !== LOCKED) throw e;
    log(`follow-ups: another poll is filing for ${repo}`);
    return {};
  }
  try {
    return await fileFollowUpsLocked(args); // reads the queue again under the lock: the other pass may have filed it
  } finally {
    release();
  }
}

/** The per-repo lock a follow-up filing pass holds (REQ-LINEAR-59), in the run locks dir (REQ-RUN-10). */
export function followUpFilingLock(repo) {
  const key = createHash('sha256').update(resolve(repo)).digest('hex').slice(0, 8);
  return join(stateDir(), 'locks', `follow-ups-${basename(resolve(repo))}-${key}`);
}

async function fileFollowUpsLocked({ repo, project, config, client, log, base = 'HEAD', capacityFn = null, keelRoot = KEEL_ROOT }) {
  const pending = pendingFollowUps(repo, FILE_TRIES);
  if (!pending.length) return {};
  const filed = new Map(); // source → new issue IDs
  const sourceOpen = new Map(); // source → still open, so its follow-up waits for it (REQ-LINEAR-28)
  // A source Linear no longer finds (archived or deleted) is not open: its follow-ups wait for nothing, are filed in the
  // polled project with no source, and send it no notice (REQ-LINEAR-52). Any other error is the item's filing error.
  const gone = new Set();
  const isOpen = async (id) => {
    if (!sourceOpen.has(id)) {
      let open;
      try {
        open = !['completed', 'canceled'].includes(await client.stateType(id));
      } catch (e) {
        if (networkFailure(e) || !ARCHIVED.test(e.message)) throw e;
        gone.add(id);
        open = false;
        log(`follow-up source ${id} not found in Linear; filing its follow-ups in ${project}`);
      }
      sourceOpen.set(id, open);
    }
    return sourceOpen.get(id);
  };
  const errors = [];
  // A comment is a notice about filing, not the filing: its Linear error is collected and returned like any other
  // filing error, so it never stops a poll (REQ-LINEAR-22). A source the poll's archive step already archived answers
  // `Entity not found`: its notice is skipped and logged, not an error (REQ-LINEAR-49); any other error stays one
  // (REQ-LINEAR-50).
  const notify = async (id, body) => {
    if (gone.has(id)) return; // REQ-LINEAR-52
    try {
      await client.comment(id, body);
    } catch (e) {
      if (networkFailure(e)) throw e; // REQ-LINEAR-40
      if (ARCHIVED.test(e.message)) {
        log(`follow-up notice skipped: ${id} is archived`);
        return;
      }
      errors.push(`comment on ${id}: ${e.message}`);
    }
  };
  const report = async (failed) => {
    for (const [source, ids] of filed)
      if (source)
        await notify(
          source,
          `keel: follow-ups filed: ${ids.join(', ')}${failed ? '; filing the rest failed.' : '. The loop builds them in priority order.'}`,
        );
  };
  let current = null;
  let unarchived = null; // the workspace's unarchived issues, once read (REQ-LINEAR-37)
  const unbuilt = new Map(); // project → its open Keel-filed follow-ups, once read (REQ-LINEAR-42)
  // project → its count and how many queued items wait for it: a full project holds only its own items (REQ-LINEAR-48).
  const held = new Map();
  const recordHeld = () => {
    for (const [p, { open, waiting }] of held) {
      recordPollAttempt(repo, {
        issue: null,
        outcome: 'held',
        detail: { reason: 'unbuilt', unbuilt: open, max: config.followUpOpenMax, waiting, ...(p === project ? {} : { project: p }) },
      });
      log(
        `follow-ups held${p === project ? '' : ` for project ${p}`}: ${open} unbuilt follow-ups >= ${config.followUpOpenMax} (followUpOpenMax); ${waiting} wait in the queue`,
      );
    }
  };
  let keel = null; // Keel's home, read once a finding may cite Keel's code (REQ-LINEAR-48)
  let atBase = null; // the repo's files at base, read once (REQ-LINEAR-48)
  // Every Linear error is caught here (REQ-LINEAR-22), recorded against the item, and returned, so one bad item cannot
  // stop every later poll.
  try {
    const seen = new Map(); // project → the titles and descriptions of its open and recently closed issues
    const seenIn = async (p) => {
      if (!seen.has(p)) {
        const listed = await client.listIssues(p, { closedWithinDays: DUP_CLOSED_DAYS });
        // A finding already appended to a card is in its description, not its title (REQ-LINEAR-38).
        seen.set(p, {
          known: new Set(listed.map((i) => titleKey(i.title))),
          texts: listed.map((i) => (i.description ?? '').toLowerCase()),
        });
      }
      return seen.get(p);
    };
    await seenIn(project);
    const routes = new Map(); // finding → its keelRoute answer, read once (REQ-LINEAR-48)
    const routeOf = (f) => {
      if (!routes.has(f))
        routes.set(
          f,
          keelRoute(f, (atBase ??= filesAt(repo, base)), repo, project, () => (keel ??= keelHome(keelRoot))),
        );
      return routes.get(f);
    };
    const destOf = (f) => {
      const r = routeOf(f);
      return r && !r.why ? r.project : project;
    };
    // When a cap ends the pass at `f`, the items from `f` on that go to a full project wait for it too (REQ-LINEAR-48).
    const holdRest = (f) => {
      for (const r of pending.slice(pending.indexOf(f))) {
        const h = held.get(destOf(r));
        if (h) h.waiting++;
      }
    };
    let cards = null; // open findings cards that take appends, oldest first, read once (REQ-LINEAR-38)
    for (const f of pending) {
      // A finding on Keel's own code is filed in Keel's project, deduped there, and never appended to a card of this
      // project (REQ-LINEAR-48).
      const route = routeOf(f);
      if (route?.why) log(`follow-up "${f.title}" cites Keel's own code, but ${route.why}; filing it in ${project}`);
      const home = route && !route.why ? route : null;
      const dest = destOf(f);
      const { known, texts } = await seenIn(dest);
      if (known.has(titleKey(f.title)) || texts.some((t) => t.includes(titleKey(f.title)))) {
        recordPollAttempt(repo, { issue: f.source, outcome: 'dup', detail: { source: f.source, title: f.title } });
        continue;
      }
      // Fixed on the base since it was found: filing it would only make a builder report "already satisfied" (REQ-LINEAR-27).
      const stale = home ? null : staleReason(repo, base, f.cite);
      const human = f.kind === 'human'; // filed as a no-keel card, never built (REQ-LINEAR-62)
      if (stale) {
        recordPollAttempt(repo, { issue: f.source, outcome: 'stale', detail: { source: f.source, title: f.title, reason: stale } });
        log(`follow-up "${f.title}" dropped as stale: ${stale}`);
        continue;
      }
      // A finding on a file an open findings card names goes into that card: it adds no issue, so neither the daily
      // cap nor the workspace hold applies (REQ-LINEAR-38). A human finding never joins a card Keel builds (REQ-LINEAR-62).
      const path = home || human ? null : findingPath(f, repo, base);
      if (path) {
        cards ??= (await client.listIssues(project, { stateTypes: APPEND_STATES })).sort((a, b) =>
          String(a.createdAt).localeCompare(String(b.createdAt)),
        );
        // A card takes the finding only when its kind is the finding's (a bug never runs as a chore without red proof),
        // and when the finding's open source already blocks it, so the card still waits for that source (REQ-LINEAR-28).
        current = f; // a Linear error on the item's source counts the item a try (REQ-LINEAR-52)
        const waits = f.source && (await isOpen(f.source));
        current = null;
        let into = null;
        let text = null;
        for (const c of cards)
          if (
            (c.description ?? '').split('\n').includes(appendMarker(path)) &&
            cardKind(c.description) === f.kind &&
            (!waits || (c.blockedBy ?? []).includes(f.source)) &&
            (text = appendFinding(c.description, f, path))
          ) {
            into = c;
            break;
          }
        if (into) {
          current = f;
          await client.setDescription(into.id, text);
          current = null;
          into.description = text;
          texts.push(text.toLowerCase());
          recordPollAttempt(repo, { issue: into.id, outcome: 'appended', detail: { source: f.source, title: f.title, into: into.id } });
          log(`follow-up "${f.title}" appended to ${into.id}`);
          filed.set(f.source, [...(filed.get(f.source) ?? []), `appended to ${into.id}`]);
          continue;
        }
      }
      if (filedToday(repo) >= config.followUpsPerDay) {
        log(`follow-up cap reached (${config.followUpsPerDay} per day); ${pending.length - pending.indexOf(f)} wait in the queue`);
        holdRest(f);
        break;
      }
      // Each project's unbuilt follow-ups are counted once; at followUpOpenMax its items wait until the loop builds some
      // (REQ-LINEAR-42), and the queue goes on to items for a project with room (REQ-LINEAR-48). The loop never builds a
      // human item, so it neither waits for that room nor takes it (REQ-LINEAR-62).
      if (config.followUpOpenMax > 0 && !human) {
        if (!unbuilt.has(dest))
          unbuilt.set(
            dest,
            (await client.listIssues(dest, { stateTypes: APPEND_STATES })).filter((i) => /^Found by keel/.test(i.description ?? '')).length,
          );
        const open = unbuilt.get(dest);
        if (open >= config.followUpOpenMax) {
          held.set(dest, { open, waiting: (held.get(dest)?.waiting ?? 0) + 1 });
          continue;
        }
      }
      // The workspace's room is read once, just before the first issue this pass would file (REQ-LINEAR-37).
      if (config.followUpHoldAt > 0 && capacityFn) {
        unarchived ??= (await capacityFn()).open;
        if (unarchived >= config.followUpHoldAt) {
          const waiting = pending.length - pending.indexOf(f);
          recordPollAttempt(repo, { issue: null, outcome: 'held', detail: { open: unarchived, holdAt: config.followUpHoldAt, waiting } });
          log(
            `follow-ups held: ${unarchived} unarchived issues >= ${config.followUpHoldAt} (followUpHoldAt); ${waiting} wait in the queue`,
          );
          holdRest(f);
          break;
        }
      }
      current = f;
      const blockedBy = f.source && (await isOpen(f.source)) ? { blockedBy: [f.source] } : {};
      // No source for a Keel finding, so the client files it in Keel's project, not the source's; its card is built
      // against Keel's checkout, without the line this repo's commit holds at that path (REQ-LINEAR-48).
      const description = human
        ? humanText(f.source, f)
        : home
          ? followUpText(f.source, { ...f, cite: undefined }, home.config, home.repo, 'HEAD', basename(resolve(repo)))
          : followUpText(f.source, f, config, repo, base);
      const id = await client.createIssue(
        home || gone.has(f.source) ? null : f.source,
        { title: f.title.trim(), description, priority: 4, ...blockedBy, ...(human ? { labels: [NO_KEEL] } : {}) },
        dest,
      );
      current = null;
      if (unarchived !== null) unarchived++;
      if (!human && unbuilt.has(dest)) unbuilt.set(dest, unbuilt.get(dest) + 1);
      recordPollAttempt(repo, {
        issue: id,
        outcome: 'filed',
        detail: { source: f.source, title: f.title, ...(home ? { project: dest } : {}) },
      });
      known.add(titleKey(f.title));
      filed.set(f.source, [...(filed.get(f.source) ?? []), home ? `${id} (in project ${dest})` : id]);
    }
    recordHeld();
  } catch (e) {
    // An unreachable network stops the poll and charges no item a try (REQ-LINEAR-40): the item did nothing wrong.
    if (networkFailure(e)) throw e;
    const error = e.message;
    if (current) {
      recordPollAttempt(repo, {
        issue: current.source,
        outcome: 'file-error',
        detail: { source: current.source, title: current.title, error },
      });
      if (current.source && current.tries + 1 >= FILE_TRIES)
        await notify(current.source, `keel: could not file follow-up "${current.title}" after ${FILE_TRIES} tries: ${error}`);
    }
    recordHeld();
    await report(true);
    const all = [error, ...errors].join('; ');
    log(`follow-ups not filed: ${all}`);
    return { error: all };
  }
  await report(false);
  const all = [...filed.values()].flat();
  if (all.length) log(`follow-ups filed: ${all.join(', ')}`);
  if (!errors.length) return {};
  log(`follow-up notice failed: ${errors.join('; ')}`);
  return { error: errors.join('; ') };
}

const FILE_TRIES = 3; // a follow-up Linear rejects this often leaves the queue (REQ-LINEAR-22)

/** The poll result for a filing error, so the poll exits 1 without stopping (REQ-LINEAR-22). */
const filingFailed = (r) => (r.error ? [{ outcome: 'followUpsFailed', detail: r.error }] : []);

/** Every open PR's merge state, a page of 100 at a time (REQ-LINEAR-23, REQ-LINEAR-41). */
const OPEN_PRS_QUERY = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $endCursor) {
      nodes { number headRefName baseRefName mergeable mergeStateStatus autoMergeRequest { enabledAt } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/**
 * Keel's own open PRs (`keel/<ID>` branches) that GitHub reports as conflicting with their base (REQ-LINEAR-23), or as
 * behind it with auto-merge armed (REQ-LINEAR-41). A conflicting PR is closed (GitHub keeps its commits), its branch and
 * clean worktree deleted, the issue commented on and marked deferred, so this poll builds it again on the current base.
 * A behind PR without a conflict needs no new build: its branch is updated from the base, the new head gated with the
 * issue's card and `keel/gate` posted on it, and the PR stays open with auto-merge armed (REQ-LINEAR-58). Only when
 * that update or gate fails is it closed and rebuilt, the comment naming the failed step. Without an origin remote or a
 * working `gh`, nothing is checked.
 */
async function rebuildConflicts({ repo, client, log, project = null, config = {}, base = 'HEAD', gateFn = null }) {
  if (exec('git', ['remote', 'get-url', 'origin'], repo).status !== 0) return;
  // GraphQL pages through every open PR; `gh pr list` stops at its --limit (REQ-LINEAR-41).
  const r = exec(
    'gh',
    [
      'api',
      'graphql',
      '--paginate',
      '-F',
      'owner={owner}',
      '-F',
      'name={repo}',
      '-f',
      `query=${OPEN_PRS_QUERY}`,
      '--jq',
      '.data.repository.pullRequests.nodes[]',
    ],
    repo,
  );
  if (r.status !== 0) {
    log(`conflict check skipped: gh api graphql failed: ${`${r.stdout}${r.stderr}`.trim().slice(0, 300)}`);
    return;
  }
  // `--jq` prints one PR per line, across every page.
  const prs = r.stdout
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  let open = null; // the project's open issues, read once and only when a behind PR needs its card (REQ-LINEAR-58)
  for (const pr of prs) {
    const id = /^keel\/([A-Z]+-\d+)$/.exec(pr.headRefName)?.[1];
    if (!id) continue;
    // A strict branch rule needs an up-to-date branch; with auto-merge armed, a behind PR would never merge (REQ-LINEAR-41).
    const behind = pr.mergeable !== 'CONFLICTING' && pr.mergeStateStatus === 'BEHIND' && Boolean(pr.autoMergeRequest);
    if (pr.mergeable !== 'CONFLICTING' && !behind) continue;
    const why = behind ? 'is behind' : 'conflicts with';
    const wt = worktreeOf(repo, pr.headRefName);
    if (wt && isDirty(wt)) {
      log(`${id}: PR #${pr.number} ${behind ? 'is behind its base' : 'conflicts'}, but ${wt} has uncommitted changes; left as is`);
      continue;
    }
    let failed = null; // the step that stopped the update of a behind PR (REQ-LINEAR-58)
    if (behind && gateFn) {
      open ??= project ? await client.listIssues(project) : [];
      failed = updateBehind({ repo, pr, id, issue: open.find((i) => i.id === id), config, base, gateFn, log });
      if (!failed) {
        log(`${id}: PR #${pr.number} was behind its base; updated and gated the new head, PR kept open`);
        continue;
      }
      log(`${id}: PR #${pr.number} is behind its base and the ${failed.step} step failed: ${failed.detail}`);
    }
    // Local cleanup first: gh cannot delete a branch a worktree has checked out.
    if (wt) removeParkedWorktree({ repo, path: wt, branch: pr.headRefName });
    else exec('git', ['branch', '-D', pr.headRefName], repo);
    const closed = exec(
      'gh',
      [
        'pr',
        'close',
        String(pr.number),
        '--delete-branch',
        '--comment',
        `keel: this PR ${why} the base branch after later merges${failed ? `; the ${failed.step} step of updating it failed (${failed.detail})` : ''}; building the issue again on the current base.`,
      ],
      repo,
    );
    if (closed.status !== 0) {
      log(`${id}: could not close PR #${pr.number}: ${`${closed.stdout}${closed.stderr}`.trim().slice(0, 300)}`);
      continue;
    }
    // Deferred before the comment, so a Linear error cannot leave the issue attempted with its PR gone.
    const past = behind ? 'was behind' : 'conflicted with';
    recordPollAttempt(repo, {
      issue: id,
      outcome: 'deferred',
      detail: `PR #${pr.number} ${behind ? 'was behind its base' : 'conflicted'}`,
    });
    await client.comment(
      id,
      `keel: PR #${pr.number} ${past} the base branch; building again on the current base.${failed ? ` Updating it failed at the ${failed.step} step: ${failed.detail}` : ''}`,
    );
    log(`${id}: PR #${pr.number} ${behind ? 'was behind its base' : 'conflicted'}; building again`);
  }
}

const STUCK_DRAFT_MS = 2 * DAY_MS; // a draft green for longer waits on a human review (REQ-POLL-5)
const GREEN_CHECKS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/** A rollup entry's result: a check run's conclusion (empty while it runs), or a commit status's state. */
const checkResult = (c) => String((c.__typename === 'StatusContext' ? c.state : (c.conclusion ?? c.state)) ?? '').toUpperCase();

/** Every check passed, and `keel/gate` among them (REQ-POLL-5): a draft with a failed or pending one is not flagged. */
const allGreen = (rollup) =>
  Array.isArray(rollup) &&
  rollup.every((c) => GREEN_CHECKS.has(checkResult(c))) &&
  rollup.some((c) => c.__typename !== 'CheckRun' && c.context === GATE_CONTEXT && checkResult(c) === 'SUCCESS');

/** The PR comment bodies, or `{ error }` when gh could not read them. */
function prComments(repo, number) {
  const r = exec('gh', ['pr', 'view', String(number), '--json', 'comments'], repo);
  if (r.status !== 0) return { error: outText(r) || `gh exited ${r.status ?? r.signal}` };
  try {
    return { bodies: (JSON.parse(r.stdout).comments ?? []).map((c) => c.body ?? '') };
  } catch (e) {
    // REQ-POLL-5: output gh did not write as JSON is a gh failure; the PR is not flagged this poll, never twice.
    if (!(e instanceof SyntaxError)) throw e;
    return { error: `gh pr view printed no JSON: ${r.stdout.trim().slice(0, 300)}` };
  }
}

/**
 * Keel's own open draft PRs (`keel/<ID>` branches) created over 48 hours ago with every check green and `keel/gate`
 * success (REQ-POLL-5): `keel run` opens a risky PR as a draft, a draft never merges, and its path lease holds every
 * card on the same files. Each is flagged once: a comment and priority 1 on the issue, the same comment on the PR, and a
 * `waiting on review` log line. A PR that already has the comment is left alone. It never marks a PR ready or merges it.
 * Without an origin remote, nothing is checked; a gh or Linear failure is logged and the poll goes on.
 */
async function flagStuckDrafts({ repo, client, log, base, now = Date.now() }) {
  if (exec('git', ['remote', 'get-url', 'origin'], repo).status !== 0) return;
  const r = exec(
    'gh',
    ['pr', 'list', '--state', 'open', '--draft', '--limit', '100', '--json', 'number,headRefName,createdAt,statusCheckRollup,url'],
    repo,
  );
  if (r.status !== 0) {
    log(`draft check skipped: gh pr list failed: ${outText(r)}`);
    return;
  }
  let prs;
  try {
    prs = r.stdout.trim() ? JSON.parse(r.stdout) : [];
  } catch (e) {
    // REQ-POLL-5: output gh did not write as JSON is a gh failure; it is logged and never stops the poll.
    if (!(e instanceof SyntaxError)) throw e;
    log(`draft check skipped: gh pr list printed no JSON: ${r.stdout.trim().slice(0, 300)}`);
    return;
  }
  let open = null; // every open branch's files, read once and only when a draft is stuck
  for (const pr of Array.isArray(prs) ? prs : []) {
    const id = /^keel\/([A-Z]+-\d+)$/.exec(pr.headRefName ?? '')?.[1];
    const age = now - Date.parse(pr.createdAt);
    if (!id || !(age > STUCK_DRAFT_MS) || !allGreen(pr.statusCheckRollup)) continue;
    const flag = `keel: PR #${pr.number} is a draft`;
    const read = prComments(repo, pr.number);
    if (read.error) {
      log(`${id}: PR #${pr.number} comments not read: ${read.error}; draft not flagged this poll`);
      continue;
    }
    if (read.bodies.some((b) => b.startsWith(flag))) continue;
    open ??= openBranchFiles(repo, base, { own: null, log });
    const files = leasedFiles(open.get(pr.headRefName) ?? open.get(`PR #${pr.number} (${pr.headRefName})`) ?? []);
    const days = Math.floor(age / DAY_MS);
    const text = `${flag} with green checks for ${days} days and holds the path lease on ${files.length ? files.join(', ') : 'no code paths'}; review it and mark it ready, or close it to free the queue`;
    // Linear may refuse the issue: a card file's ID is no issue, or it is deleted. The PR comment below still marks the
    // draft, so one bad draft never stops this poll or a later one.
    for (const [what, call] of [
      ['comment', () => client.comment(id, text)],
      ['priority', () => client.setPriority(id, 1)],
    ]) {
      try {
        await call();
      } catch (e) {
        if (networkFailure(e)) throw e; // REQ-LINEAR-40
        log(`${id}: PR #${pr.number} not flagged on the issue (${what}): ${e.message}`);
      }
    }
    const posted = exec('gh', ['pr', 'comment', String(pr.number), '--body', text], repo);
    if (posted.status !== 0) log(`${id}: PR #${pr.number} comment failed: ${outText(posted)}; the next poll flags it again`);
    log(`waiting on review: ${id} PR #${pr.number} (${days} days)`);
  }
}

/** The first `n` chars of a command's output, for a comment or log line. */
const outText = (r, n = 300) => `${r.stdout ?? ''}${r.stderr ?? ''}${r.error?.message ?? ''}`.trim().slice(-n);

/**
 * The held-out directory `keel run` keeps for this issue's card (run.js `heldDir`), or null when it holds none authored
 * for this card text: the same worktree key, and the same card hash `heldOutFor` compares (REQ-LINEAR-58).
 */
function heldOutDirFor(repo, card) {
  const key = `${basename(repo)}-${createHash('sha256').update(resolve(repo)).digest('hex').slice(0, 8)}-${card.id}`;
  const dir = join(stateDir(), 'heldout', key);
  const hashFile = `${dir}.card-hash`;
  const hash = createHash('sha256').update(JSON.stringify(card)).digest('hex');
  return existsSync(dir) && readdirSync(dir).length && existsSync(hashFile) && readFileSync(hashFile, 'utf8').trim() === hash ? dir : null;
}

/**
 * Bring a behind, non-conflicting PR up to date without a new build (REQ-LINEAR-58): GitHub merges the base into the
 * branch (`gh pr update-branch`), the new head is fetched and gated in a temporary checkout with the issue's card and
 * its held-out directory, and `keel/gate` is posted on it, so the PR stays open with its auto-merge armed. Returns null
 * on success, else `{ step, detail }` naming the step that failed (card, update, fetch, gate, or status).
 */
function updateBehind({ repo, pr, id, issue, config, base, gateFn, log }) {
  if (!issue) return { step: 'card', detail: `${id} is not an open issue in the project` };
  let card;
  try {
    card = cardFromIssue(issue);
  } catch (e) {
    // REQ-LINEAR-58: a card that cannot be read is a failed step, so the PR falls back to a rebuild, which reports it.
    return { step: 'card', detail: e.message };
  }
  const baseBranch = pr.baseRefName ?? base.replace(/^origin\//, '');
  const updated = exec('gh', ['pr', 'update-branch', String(pr.number)], repo);
  if (updated.status !== 0) return { step: 'update', detail: outText(updated) };
  const heads = `refs/remotes/origin/${pr.headRefName}`;
  const fetched = exec(
    'git',
    ['fetch', '--quiet', 'origin', `+refs/heads/${pr.headRefName}:${heads}`, `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
    repo,
  );
  if (fetched.status !== 0) return { step: 'fetch', detail: outText(fetched) };
  const head = exec('git', ['rev-parse', '--verify', '--end-of-options', `${heads}^{commit}`], repo).stdout.trim();
  // As `keel run` does: a card that names its own held-out tests is gated with them as written; only a card without
  // one gets the directory `keel run` authored for it (REQ-LINEAR-58, REQ-RUN-17).
  const held = card.heldOut ?? heldOutDirFor(repo, card);
  const text = card.heldOut || !held ? card.text : builderText(card).replace(/^(# .*\n)/, `$1heldOut: ${held}\n`);
  log(`${id}: PR #${pr.number} updated; gating ${head} against origin/${baseBranch}${held ? ' with its held-out tests' : ''}`);
  let failure = null;
  try {
    withTempWorktree(repo, head, (wt) => {
      const gate = gateFn({ repo: wt, base: `origin/${baseBranch}`, card, text, log });
      if (gate.error) {
        failure = { step: 'gate', detail: gate.error };
        return;
      }
      const { receipt } = gate;
      if (receipt.head !== head) {
        failure = { step: 'gate', detail: `the gate ran on ${receipt.head}, not ${head}` };
        return;
      }
      if (!receipt.pass) {
        const stages = receipt.results
          .filter((r) => !r.pass)
          .map((r) => `${r.name}: ${[...new Set((r.problems ?? []).map((p) => p.rule))].join(', ') || '(no rule)'}`);
        failure = { step: 'gate', detail: `${gateDescription(receipt, config)}; ${stages.join('; ')}` };
        return;
      }
      const status = postGateStatus(wt, receipt, config);
      if (!status.ok) failure = { step: 'status', detail: `${GATE_CONTEXT} not posted: ${status.out.slice(-300)}` };
    });
  } catch (e) {
    // REQ-LINEAR-58: a gate that cannot run (no checkout, a crash) is a failed step, never a reason to stop the poll.
    return { step: 'gate', detail: `could not run: ${e.message}` };
  }
  if (failure) return failure;
  // A self-merge waiting on the old certified SHA now waits on this one (REQ-MERGE-3).
  for (const m of pendingSelfMerges(repo)) if (m.issue === id) recordSelfMerge(repo, { issue: id, pr: m.pr, sha: head });
  return null;
}

const DEPENDABOT = 'dependabot[bot]';

/**
 * Gate one head with `keel gate --json` (REQ-LINEAR-53), the same gate a person runs by hand: `repo` is a checkout at
 * the head, `card` the card derived from its commit types. The card file goes in the state dir, outside the checkout,
 * so the tree stays clean. `text` is the whole card instead (REQ-LINEAR-58). Returns `{ receipt }`, or `{ error }` when the gate did not run to a receipt.
 */
export function gateHead({ repo, base, card, text = null }) {
  const dir = join(stateDir(), text ? 'behind' : 'dependabot');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${card.id}.md`);
  writeFileSync(file, text ?? `# ${card.id}\nkind: ${card.kind}\nsize: ${card.size}\n`);
  const r = exec(
    nodeBin(), // REQ-GATE-124
    [join(KEEL_ROOT, 'bin', 'keel.js'), 'gate', '--json', '--base', base, '--card', file, '--repo', repo],
    repo,
  );
  // Exit 0 or 1 with the receipt on stdout is a gate result; anything else (a usage error, a crash) is not.
  if ((r.status === 0 || r.status === 1) && r.stdout.trim().startsWith('{')) return { receipt: JSON.parse(r.stdout) };
  return { error: `keel gate exited ${r.status ?? r.signal}: ${`${r.stderr ?? ''}${r.error?.message ?? ''}`.trim().slice(-1500)}` };
}

/** Open PRs by Dependabot, a page of 100 at a time: number, base branch, and head SHA (REQ-LINEAR-53). */
function dependabotPrs(repo, log) {
  const r = exec(
    'gh',
    [
      'api',
      '--paginate',
      'repos/{owner}/{repo}/pulls?state=open&per_page=100',
      '--jq',
      '.[] | {number, login: .user.login, base: .base.ref, head: .head.sha}',
    ],
    repo,
  );
  if (r.status !== 0) {
    log(`dependabot check skipped: gh api pulls failed: ${`${r.stdout}${r.stderr}`.trim().slice(0, 300)}`);
    return [];
  }
  return r.stdout
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((p) => p.login === DEPENDABOT);
}

/** Whether `sha` has a `keel/gate` status (REQ-LINEAR-55); null when GitHub could not say. */
function hasGateStatus(repo, sha) {
  const r = exec('gh', ['api', '--paginate', `repos/{owner}/{repo}/commits/${sha}/statuses`, '--jq', '.[].context'], repo);
  if (r.status !== 0) return null;
  return r.stdout.split('\n').some((l) => l.trim() === GATE_CONTEXT);
}

/** The PR comment for a head that failed the gate (REQ-LINEAR-54): the failing stage and each failed stage's rules. */
function dependabotFailedComment(receipt, config) {
  const stages = receipt.results
    .filter((r) => !r.pass)
    .map((r) => `- ${r.name}: ${[...new Set((r.problems ?? []).map((p) => p.rule))].join(', ') || '(no rule)'}`);
  return `keel: the gate ${gateState(receipt) === 'error' ? 'could not judge' : 'failed on'} ${receipt.head.slice(0, 12)}: ${gateDescription(receipt, config)}.\n\n${stages.join('\n')}\n\nThe PR stays open. Keel never pushes to a Dependabot branch: fix the cause on the base branch, then have Dependabot rebase this PR; its new head is gated by the next poll.`;
}

/**
 * Gate each open Dependabot PR whose base branch requires `keel/gate` and whose head has no `keel/gate` status yet
 * (REQ-LINEAR-53, REQ-LINEAR-55): nothing else posts that status, so without it the PR never merges. The head is
 * gated in a temporary detached checkout against the PR's base on origin, and its status posted on that SHA. A failing
 * gate is commented on the PR, which stays open; Keel never pushes to the Dependabot branch (REQ-LINEAR-54). Without
 * an origin remote, or with `gateFn` null (a test fake of other behavior), nothing is checked.
 */
function gateDependabot({ repo, config, log, gateFn }) {
  if (!gateFn || exec('git', ['remote', 'get-url', 'origin'], repo).status !== 0) return [];
  const results = [];
  const required = new Map(); // base branch → whether it requires keel/gate
  for (const pr of dependabotPrs(repo, log)) {
    const label = `PR #${pr.number}`;
    if (!required.has(pr.base)) required.set(pr.base, keelGateRequired(repo, pr.base));
    if (!required.get(pr.base)) continue;
    const gated = hasGateStatus(repo, pr.head);
    if (gated === null) {
      log(`${label}: could not read the statuses of ${pr.head}; not gated this poll`);
      continue;
    }
    if (gated) continue;
    const fetched = exec('git', ['fetch', '--quiet', 'origin', pr.base, `refs/pull/${pr.number}/head`], repo);
    if (fetched.status !== 0) {
      log(`${label}: git fetch failed: ${fetched.stderr.trim().slice(0, 300)}; not gated this poll`);
      continue;
    }
    // A head pushed since the list was read is not the one fetched; the next poll gates the new head.
    if (exec('git', ['cat-file', '-e', `${pr.head}^{commit}`], repo).status !== 0) {
      log(`${label}: head ${pr.head} moved before it was fetched; the next poll gates the new head`);
      continue;
    }
    const base = `origin/${pr.base}`;
    log(`${label}: gating Dependabot head ${pr.head} against ${base}`);
    let outcome;
    try {
      outcome = withTempWorktree(repo, pr.head, (wt) => {
        const card = { ...dependabotCard(wt, base), id: `dependabot-${pr.number}-${pr.head.slice(0, 12)}` };
        const gate = gateFn({ repo: wt, base, card, log });
        if (gate.error) return { outcome: 'dependabotFailed', detail: gate.error };
        const { receipt } = gate;
        if (receipt.head !== pr.head) return { outcome: 'dependabotFailed', detail: `the gate ran on ${receipt.head}, not ${pr.head}` };
        const status = postGateStatus(wt, receipt, config);
        if (!status.ok) return { outcome: 'dependabotFailed', detail: `${GATE_CONTEXT} status not posted: ${status.out.slice(-500)}` };
        log(`${label}: status ${GATE_CONTEXT} ${gateState(receipt)} on ${receipt.head}`);
        if (receipt.pass) return { outcome: 'dependabotGated', detail: { state: gateState(receipt) } };
        const commented = exec('gh', ['pr', 'comment', String(pr.number), '--body', dependabotFailedComment(receipt, config)], wt);
        if (commented.status !== 0)
          return {
            outcome: 'dependabotFailed',
            detail: `gate failed; PR comment failed: ${`${commented.stdout}${commented.stderr}`.trim().slice(0, 300)}`,
          };
        return { outcome: 'dependabotGated', detail: { state: gateState(receipt) } };
      });
    } catch (e) {
      outcome = { outcome: 'dependabotFailed', detail: `gate could not run: ${e.message}` };
    }
    if (outcome.outcome === 'dependabotFailed') log(`${label}: ${outcome.detail}`);
    results.push({ issue: label, ...outcome });
  }
  return results;
}

/**
 * The card of a Dependabot head (REQ-LINEAR-53): kind from its commit types, as `keel gate` without `--card` derives
 * it; a head with no conventional commit type, as Dependabot writes by default ("Bump x from 1 to 2"), is a chore.
 */
function dependabotCard(wt, base) {
  try {
    return branchCard(wt, base);
  } catch (e) {
    // REQ-LINEAR-53: only the "no conventional commit type" usage error means kind chore; any other error goes on.
    if (!(e instanceof UsageError)) throw e;
    return { kind: 'chore', size: 'S', paths: [], allowEdits: [], acceptance: [], heldOut: null };
  }
}

/** The worktree that has `branch` checked out, or null. */
function worktreeOf(repo, branch) {
  const out = exec('git', ['worktree', 'list', '--porcelain'], repo).stdout;
  for (const block of out.split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (path && block.split('\n').includes(`branch refs/heads/${branch}`)) return path;
  }
  return null;
}

/**
 * Queue a run's found work in the poll ledger (REQ-LINEAR-22), whatever the outcome, so none is lost. `ref` is the
 * commit the findings are about (a run's branch, an audited merge): each item that cites a `path:line` there keeps that
 * line's text and the commit as `cite`, so filing can tell whether the base fixed it since (REQ-LINEAR-27). Each item
 * also keeps that commit and the run's `pr` as `found`, the context of its filed card.
 */
export function queueFollowUps(repo, source, followUps, ref = null, pr = null) {
  if (!followUps?.length) return;
  const sha = ref && exec('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], repo);
  const at = sha?.status === 0 ? sha.stdout.trim() : null;
  const files = at && filesAt(repo, at);
  const cited = followUps.map((f) => {
    const c = at && citation(f, files);
    const text = c && linesAt(repo, at, c.path)?.[c.line - 1];
    const found = { ...f, found: { commit: at, pr } };
    return text ? { ...found, cite: { path: c.path, line: c.line, text, ref: at } } : found;
  });
  recordPollAttempt(repo, { issue: source, outcome: 'found', detail: cited });
}

/** A refine answer as the comment the owner reads (REQ-LINEAR-33). */
const refineHead = (r) => `keel: refine turn (tier ${r.tier})`;

/**
 * The refine step before a build (REQ-LINEAR-32, -33): returns `{ issue }` to build (refined or as written), or
 * `{ outcome }` when this pass builds nothing (split, needs a human, proven done). `refineFn` runs the turn; null skips it.
 */
async function refineStep({ repo, base, config, client, issue, project, log, refineFn, reserved }) {
  if (!refineFn || !config.refineIssues) return { issue };
  const why = refineReason(issue);
  if (!why) return { issue };
  const r = refineFn({ repo, base, config, issue, why, reserved, log });
  const p = r.parsed;
  if (p.kind === 'unparsed') {
    // A visible failure, never a silent one: the issue is built as written, as before refining existed.
    log(`${issue.id}: refine output did not parse (${p.why}); building the issue as written`);
    await client.comment(
      issue.id,
      `${refineHead(r)}: the output did not parse (${p.why}), so keel builds the issue as written.\n\n${trim(r.output, 1500) ?? ''}`,
    );
    return { issue };
  }
  if (p.kind === 'human') {
    await client.comment(
      issue.id,
      `${refineHead(r)}: this issue needs your answer before it can be built:\n\n**${p.question}**\n\nAnswer in the description (or add a \`keel\` block with Requirements and Acceptance), then retry with \`keel poll --issue ${issue.id}\`.`,
    );
    return { outcome: { outcome: 'needsHuman', issue: issue.id, question: p.question, detail: { question: p.question } } };
  }
  if (p.kind === 'done') {
    const done = verifyDone({ repo, base, config, reason: `already satisfied: ${p.evidence}` });
    if (done.ok) {
      await closeDone(
        client,
        issue.id,
        `${refineHead(r)}: already done, closed without a build. Evidence: ${done.evidence.join('; ')}; checks green on base ${done.baseSha.slice(0, 12)}: ${done.checks.join(', ') || '(none configured)'}.`,
      );
      return { outcome: { outcome: 'alreadyDone', issue: issue.id } };
    }
    await client.comment(
      issue.id,
      `${refineHead(r)}: says already done (${p.evidence}), but the evidence did not hold: ${done.why}. Building the issue as written.`,
    );
    return { issue };
  }
  if (p.kind === 'split') {
    const children = [];
    try {
      for (const c of p.cards) {
        const fields = {
          title: c.title,
          description: `Split by keel from ${issue.id}.\n\n${c.body}\n`,
          priority: issue.priority, // Linear's 0 (no priority) included (REQ-LINEAR-33)
          blockedBy: children.length ? [children.at(-1)] : [],
          parent: issue.id,
        };
        children.push(await client.createIssue(issue.id, fields, project));
      }
      await client.comment(
        issue.id,
        `${refineHead(r)}: too big for one build; split into ${children.join(', ')}. They build in that order; this issue builds nothing itself.`,
      );
    } catch (e) {
      // Recorded before the error goes on, so the next poll does not split the issue again (REQ-LINEAR-33). With no
      // child filed for lack of network, nothing happened: the next poll refines the issue again (REQ-LINEAR-40).
      if (children.length || !networkFailure(e))
        recordPollAttempt(repo, { issue: issue.id, outcome: 'split', detail: { children, error: e.message } });
      throw e;
    }
    return { outcome: { outcome: 'split', issue: issue.id, children, detail: { children } } };
  }
  const description = `${REFINED_HEADING}\n\n${p.body}\n\n## Original description\n\n${issue.description ?? ''}`;
  await client.setDescription(issue.id, description);
  // The refined card may name paths the original did not: it waits for an open branch on them (REQ-LEASE-3).
  const held = cardLease(repo, base, cardFromIssue({ ...issue, description }), log);
  await client.comment(
    issue.id,
    `keel: refined this issue before building (refine turn on tier ${r.tier}: ${why}). The card is now at the top of the description:\n\n${p.body}`,
  );
  recordPollAttempt(repo, { issue: issue.id, outcome: 'refined', detail: { why } });
  if (held.length) {
    log(`${issue.id} waits for path lease: ${describeConflicts(held)}`);
    return { outcome: { outcome: 'leased', issue: issue.id } };
  }
  return { issue: { ...issue, description } };
}

/** The reasons of a card-check deferral, without the base sha; a legacy row's detail holds `missing` only (REQ-CARD-15). */
const deferReasons = (d) => JSON.stringify(['missing', 'traceability', 'lockedTests', 'lockedWithoutAllow'].map((k) => d?.[k] ?? []));

/**
 * Before a build (REQ-LINEAR-44, REQ-CARD-15): judge the card with `judgeCard`, the function `keel check-card` uses. When
 * it rejects the card, return a `deferred` outcome without a build, so the next poll tries again, and comment
 * check-card's messages unless the issue's latest poll row already deferred it for the same reasons. Returns null when
 * the card would build.
 */
async function deferRejected({ repo, base, client, issue, card, log }) {
  const { sha, messages, ...reasons } = judgeCard(repo, base, card);
  if (!messages.length) return null;
  log(`${issue.id} deferred: ${messages.join('; ')}`);
  const last = latestPollRow(repo, issue.id);
  const same = last?.outcome === 'deferred' && deferReasons(last.detail) === deferReasons(reasons);
  if (!same) {
    const { missing } = reasons;
    const head = missing.length
      ? `keel: deferred, not built: the card's \`paths\` name ${missing.map((p) => `\`${p}\``).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not on the base (${sha.slice(0, 12)}) and the card does not mark new. A dependency may not be merged yet, or the card may belong to another repo. Merge the dependency, fix the path, or mark a new file in the card text ("the new file \`${missing[0]}\`"); the next poll tries again.`
      : `keel: deferred, not built: \`keel check-card\` rejects the card on the base (${sha.slice(0, 12)}), so the gate would fail the build. Fix the card; the next poll tries again.`;
    await client.comment(issue.id, `${head}\n\n${messages.map((m) => `- ${m}`).join('\n')}`);
  }
  return { outcome: 'deferred', issue: issue.id, detail: reasons };
}

/**
 * Before any refine or worker turn (REQ-LINEAR-64): when a first-parent commit of base names the issue as merged and
 * the REQ-LINEAR-33 done check holds on base, close the issue and return the `alreadyDone` outcome. When the checks
 * do not hold, say so on the issue and return null, so it builds as written; with no such commit, return null.
 */
async function mergedOnBase({ repo, base, config, client, issue, log }) {
  const merged = mergedCommit(repo, base, issue.id);
  if (!merged) return null;
  const sha7 = merged.sha.slice(0, 7);
  const done = verifyDone({ repo, base, config, reason: `already satisfied: commit ${merged.sha}` });
  if (!done.ok) {
    log(`${issue.id}: merged in ${sha7} but the checks did not hold: ${done.why}; building as written`);
    await client.comment(issue.id, `keel: merged in ${sha7} but the checks did not hold: ${done.why}; building as written`);
    return null;
  }
  await closeDone(
    client,
    issue.id,
    `keel: already merged on base in ${sha7} (${merged.subject}); closed without a build. Checks green on base ${done.baseSha.slice(0, 12)}: ${done.checks.join(', ') || '(none configured)'}`,
  );
  log(`${issue.id}: already merged on base in ${sha7}`);
  return { outcome: 'alreadyDone', issue: issue.id, detail: { merged: merged.sha } };
}

/**
 * One issue → (merged on base) → (refine) → card → run → report cycle (REQ-LINEAR-4, -5, -32, -64). `runFn` defaults
 * to `run` from run.js and `refineFn` to the refine turn; tests inject fakes so no live worker or gate runs.
 */
async function runOne({ repo, base, pr, merge, log, config, client, issue: picked, project, runFn, refineFn, reserved }) {
  const merged = await mergedOnBase({ repo, base, config, client, issue: picked, log });
  if (merged) return merged;
  const step = await refineStep({ repo, base, config, client, issue: picked, project, log, refineFn, reserved });
  if (step.outcome) return step.outcome;
  const { issue } = step;
  const card = cardFromIssue(issue);
  const rejected = await deferRejected({ repo, base, client, issue, card, log });
  if (rejected) return rejected;
  const result = runFn({ repo, card, config, base, pr, merge, reserved, log });
  // Found work is queued before any Linear call, so a Linear error cannot lose it (REQ-LINEAR-22).
  queueFollowUps(repo, issue.id, result.followUps, result.branch, result.pr?.ok ? result.pr.out.trim().split('\n').at(-1) : null);
  // Recorded before any Linear call too, so a later poll merges it whatever this report does (REQ-MERGE-1).
  if (merge && result.pass && result.pr?.ok && result.merge?.selfMerge)
    recordSelfMerge(repo, { issue: issue.id, pr: result.pr.out.trim().split('\n').at(-1), sha: result.receipt.head });
  try {
    return await reportRun({ repo, base, config, client, issue, result, log, project });
  } catch (e) {
    // The build ran and was paid for: record it, then fail visibly, so the next poll does not build it again
    // (REQ-LINEAR-6). A transient stop stays retryable (REQ-LINEAR-19).
    const outcome = DEFERRED_STOPS.has(result.stopped) ? 'deferred' : 'reportFailed';
    recordPollAttempt(repo, { issue: issue.id, outcome, detail: e.message });
    const down = networkFailure(e);
    // Linear never heard of this build, and the issue state is unchanged: say which issue, so a human reports it (REQ-LINEAR-40).
    if (down)
      log(
        `${issue.id} built (branch ${result.branch}) but not reported to Linear: network unreachable (${down.host}: ${down.code}); recorded ${outcome}`,
      );
    throw e;
  }
}

/** Report one run's result to Linear (REQ-LINEAR-5, -13, -16, -18, -19, -45); returns the poll outcome. */
async function reportRun({ repo, base, config, client, issue, result, log, project }) {
  // Work a hook kept from being committed (REQ-RUN-65) is never removed: the comment and the log name it (REQ-LINEAR-45).
  const kept = !result.pass && result.worktree && holdsUncommitted(result.worktree);
  const keptLine = kept ? `worktree kept: uncommitted changes in ${result.worktree}` : null;
  if (keptLine) log(`${issue.id}: ${keptLine}`);
  const noted = (body) => (keptLine ? `${body}\n\n${keptLine}` : body);
  // A run takes minutes; a human or another session may have closed the issue meanwhile. Never reopen it (REQ-LINEAR-16).
  if (['completed', 'canceled'].includes(await client.stateType(issue.id))) {
    await client.comment(
      issue.id,
      noted(
        `keel: this issue was closed while keel ran, so its state is unchanged. Keel's ${result.pass ? 'passing' : 'unfinished'} branch \`${result.branch}\` is not needed; remove it with \`keel clean\`.`,
      ),
    );
    return { outcome: 'closedMeanwhile', issue: issue.id, result };
  }
  // A pass without its PR is not done: say why and leave the issue where it is (REQ-LINEAR-18).
  if (result.pass && result.pr && !result.pr.ok) {
    await client.comment(
      issue.id,
      `keel: passed on tier ${result.tier}, attempt ${result.attempt}, but the PR step failed, so the issue stays open.\n\n${trim(result.pr.out, 2000)}\n\nThe certified branch \`${result.branch}\` is in ${result.worktree}; push it and open the PR, or retry with \`keel poll --issue ${issue.id}\`.`,
    );
    return { outcome: 'prFailed', issue: issue.id, result };
  }
  if (result.pass && result.merge?.state === 'auto') {
    await client.comment(
      issue.id,
      `keel: passed on tier ${result.tier}, attempt ${result.attempt}, tested and reviewed. PR: ${result.pr.out}\nauto-merge is on: GitHub merges it after the required checks, and \`Closes ${issue.id}\` closes this issue.`,
    );
    await client.review(issue.id);
    return { outcome: 'autoMerge', issue: issue.id, result };
  }
  if (result.pass && result.pr?.ok && result.merge?.selfMerge) {
    await client.comment(
      issue.id,
      `keel: passed on tier ${result.tier}, attempt ${result.attempt}, tested and reviewed. PR: ${result.pr.out}\nGitHub auto-merge is unavailable (${result.merge.reason}), so keel poll --merge merges ${result.receipt.head} itself once every check on it passes, and \`Closes ${issue.id}\` closes this issue.`,
    );
    await client.review(issue.id);
    return { outcome: 'selfMerge', issue: issue.id, result };
  }
  if (result.pass && !result.needsReview) {
    await client.comment(issue.id, passedComment(result));
    await client.review(issue.id);
    return { outcome: 'inReview', issue: issue.id, result };
  }
  if (result.pass) {
    await client.comment(
      issue.id,
      `keel: passed on tier ${result.tier} but touches protected work — human review required. Branch: \`${result.branch}\`.`,
    );
    return { outcome: 'needsReview', issue: issue.id, result };
  }
  // A provider limit says nothing about the card: retry it on the next poll, not never (REQ-LINEAR-19).
  if (TRANSIENT_STOPS.has(result.stopped)) {
    // A build that passed every stage but the unavailable review is kept and gated again next time (REQ-RUN-24).
    if (!result.pendingReview && result.worktree && !kept) removeParkedWorktree({ repo, path: result.worktree, branch: result.branch });
    const review = result.pendingReview
      ? ` The build passed every other stage and is kept at \`${result.branch}\`; the next poll reviews it.`
      : '';
    await client.comment(
      issue.id,
      noted(
        `keel: deferred (${result.stopped}): a model provider was unavailable, so no verdict on this card. The next poll retries it.${review}\n\n${trim(result.failure, 1000) ?? ''}`,
      ),
    );
    return { outcome: 'deferred', issue: issue.id, result };
  }
  // A real gate failure that no unreserved tier can take on: report it, and retry when a reserve frees (REQ-LINEAR-51).
  if (result.stopped === 'reserved') {
    await client.comment(issue.id, noted(reservedComment(result)));
    return { outcome: 'deferred', issue: issue.id, result };
  }
  if (result.stopped === 'config') {
    await client.comment(issue.id, noted(result.failure));
    return { outcome: 'blocked', issue: issue.id, result, detail: { stoppedBlock: keelBlock(issue) } };
  }
  if (result.stopped === 'base-red') {
    const held = await holdOnBaseRed({ client, issue, result, project, log });
    if (held) {
      await client.comment(issue.id, noted(held));
      return { outcome: 'deferred', issue: issue.id, result };
    }
  }
  if (result.stopped === 'blocked') {
    // A claim that the work is already done closes the issue once its evidence holds (REQ-LINEAR-30).
    const done = ALREADY_SATISFIED.test(result.failure ?? '') ? verifyDone({ repo, base, config, reason: result.failure }) : null;
    if (done?.ok) {
      await closeDone(client, issue.id, noted(doneComment(done, result)));
      return { outcome: 'alreadyDone', issue: issue.id, result };
    }
    const unproven = done ? `\n\nThe worker says the card is already satisfied, but the evidence did not hold: ${done.why}.` : '';
    await client.comment(issue.id, noted(`${blockedComment(result)}${unproven}`));
    return { outcome: 'blocked', issue: issue.id, result, detail: { stoppedBlock: keelBlock(issue) } };
  }
  await client.comment(issue.id, noted(failedComment(result)));
  return { outcome: 'failed', issue: issue.id, result, detail: { stoppedBlock: keelBlock(issue) } };
}

/** Whether `text` names every red file (REQ-POLL-1, -2), or, with none named, is the suite's fix card title. */
export const namesRed = (text, files, title) => (files.length ? files.every((f) => text.includes(f)) : text.includes(title));

/** A code fence longer than any backtick run in `text`, so the output tail cannot close it (REQ-POLL-1). */
const fenceFor = (text) => '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));

/** The fix card for a base red on `branch` (REQ-POLL-1): a Bug card scoped to the red files, with the output tail. */
export function baseRedCard(source, { files, output, branch, base }) {
  const title = baseRedTitle(files, branch);
  const named = files.length ? files.map((f) => `\`${f}\``).join(', ') : 'the test command';
  const tailText = trim(output, 2000) ?? '';
  const fence = fenceFor(tailText);
  const block = ['kind: bug', 'size: S', ...(files.length ? [`paths: ${files.join(', ')}`, `allowEdits: ${files.join(', ')}`] : [])];
  const description = [
    `Found by keel while building ${source}.`,
    `${named} ${files.length > 1 ? 'fail' : 'fails'} on \`${branch}\` (${base.slice(0, 12)}), outside that card's paths, so the red proof of every card in this repo fails as \`baseline-not-green\` (REQ-GATE-52). Keel holds those cards behind this one.`,
    `## Problem\n\nOutput tail of the base test run:\n\n${fence}text\n${tailText}\n${fence}`,
    `## Requirements\n\n- When the test command runs on \`${branch}\`, ${named} shall pass.`,
    `## Acceptance\n\n- [ ] ${named} ${files.length > 1 ? 'pass' : 'passes'} on the base with the fix.`,
    `\`\`\`keel\n${block.join('\n')}\n\`\`\``,
  ];
  return { title, description: `${description.join('\n\n')}\n` };
}

/** "Fix <file> red on <branch>" (REQ-POLL-1); more files name the first and the count, none names the suite. */
export const baseRedTitle = (files, branch) =>
  `Fix ${files.length ? `${files[0]}${files.length > 1 ? ` and ${files.length - 1} more` : ''}` : 'the test suite'} red on ${branch}`;

/**
 * A run stopped `base-red` (REQ-RUN-74): hold the issue behind one fix card for the red files (REQ-POLL-1, -2). An open
 * issue that names every red file is that card, unless it waits on this issue (a deadlock); else one is filed in the
 * project. This issue's description gets `keel: blocked by <ID>`, the text prerequisite the loop already waits on until
 * that issue closes (REQ-LINEAR-26, REQ-POLL-3). Returns the comment, or null when this issue itself names the red files:
 * it is the fix card, and the run is reported as an ordinary failure.
 */
async function holdOnBaseRed({ client, issue, result, project, log }) {
  const { files, branch } = result.baseRed;
  const title = baseRedTitle(files, branch);
  if (namesRed(`${issue.title ?? ''}\n${issue.description ?? ''}`, files, title)) return null;
  const open = await client.listIssues(project);
  const waitsOnThis = (i) => [...(i.blockedBy ?? []), ...textPrerequisites(i)].includes(issue.id);
  const known = open.find(
    (i) => i.id !== issue.id && !waitsOnThis(i) && namesRed(`${i.title ?? ''}\n${i.description ?? ''}`, files, title),
  );
  const fix = known?.id ?? (await client.createIssue(issue.id, { ...baseRedCard(issue.id, result.baseRed), priority: 1 }, project));
  if (!textPrerequisites(issue).includes(fix))
    await client.setDescription(issue.id, `${(issue.description ?? '').trimEnd()}\n\nkeel: blocked by ${fix}.\n`);
  const named = files.length ? files.map((f) => `\`${f}\``).join(', ') : 'the test command';
  const them = files.length > 1 ? 'them' : 'it';
  log(`${issue.id} waits for ${fix}: base red on ${branch}`);
  return `keel: held (base-red): ${named} ${files.length > 1 ? 'fail' : 'fails'} on \`${branch}\` too, outside this card, so no tier can fix ${them}. ${known ? `${fix} already covers ${them}` : `Filed ${fix} to fix ${them}`}; this issue is blocked by ${fix}, and the next poll after ${fix} closes builds it again.\n\n${trim(result.failure, 2000) ?? ''}`;
}

/**
 * The issues a red main lets the poll build (REQ-POLL-4): the fix issue its nightly row names and, transitively, the
 * open issues it waits on (`blockedBy`, with text prerequisites already added by `withPrerequisites`).
 */
function redMainQueue(issues, fix) {
  const byId = new Map(issues.map((i) => [i.id, i]));
  const keep = new Set();
  const todo = [fix.id];
  while (todo.length) {
    const id = todo.pop();
    if (keep.has(id) || !byId.has(id)) continue;
    keep.add(id);
    todo.push(...(byId.get(id).blockedBy ?? []));
  }
  return issues.filter((i) => keep.has(i.id));
}

/** REQ-LINEAR-9: the daily spend ceiling, checked before every issue and before an explicit --issue retry. */
function overBudget({ repo, config, log }) {
  if (config.dailyBudgetUsd === null) return null;
  const { usd, unpriced } = spentToday(readLedger(), resolve(repo));
  if (unpriced) log(`${unpriced} attempt(s) today have no cost data and are not counted against the ceiling`);
  if (!(usd >= config.dailyBudgetUsd)) return null;
  log(`daily budget reached: $${usd.toFixed(2)} spent of $${config.dailyBudgetUsd}`);
  return { outcome: 'budget', spent: usd };
}

/**
 * REQ-PLAN-3: the subscription plan windows, read before every issue. Returns `{ stop }` when every provider of the
 * ladder is over a `planLimits` window, else `{ reserved }`: the providers the run must skip.
 */
function planCheck({ config, log, planFn, env = process.env }) {
  if (!config.planLimits || !planFn) return { reserved: new Map() };
  const { limits, note } = ownerPlanLimits(config.planLimits, env); // REQ-PLAN-9
  const plan = planFn(config);
  savePlan(plan, stateDir()); // every gate of this poll's runs reads it for the review window (REQ-PLAN-5)
  log(`plan: ${planLine(plan)}`);
  if (note) log(note);
  const reserved = reservedProviders(plan, limits, config.lastResort, config.lastResortLimits);
  const providers = new Set(config.tiers.map((t) => t.provider));
  if (!reserved.size || ![...providers].every((p) => reserved.has(p))) return { reserved };
  const reset = nextReset(plan, limits, config.lastResort, config.lastResortLimits);
  log(`plan limit reached: ${[...reserved].map(([p, w]) => `${p} ${w}`).join('; ')}${reset ? `; next reset ${reset}` : ''}`);
  return { stop: { outcome: 'plan', reserved: Object.fromEntries(reserved) } };
}

/**
 * `keel poll --issue <ID>` (REQ-LINEAR-14): an explicit human retry of one open issue, even if a previous poll
 * decided it. The `no-keel` opt-out still wins, and an invalid card raises its reason instead of skipping.
 */
async function pollOne({ repo, project, client, config, base, pr, merge, log, runFn, refineFn, only, reserved, capacityFn, keelRoot }) {
  const issues = await client.listIssues(project);
  const issue = issues.find((i) => i.id === only);
  if (!issue || (issue.labels ?? []).some((l) => l.toLowerCase() === 'no-keel')) {
    log(`${only} is not an open, eligible issue in ${project}; nothing to run`);
    return [{ outcome: 'none' }];
  }
  const held = cardLease(repo, base, cardFromIssue(issue), log);
  if (held.length) {
    // An open branch changes the same files: building now would conflict with it (REQ-LEASE-3). Not an attempt.
    log(`${issue.id} waits for path lease: ${describeConflicts(held)}`);
    return [{ outcome: 'leased', issue: issue.id }];
  }
  const outcome = await runOne({ repo, base, pr, merge, log, config, client, issue, project, runFn, refineFn, reserved });
  // A refined card whose paths an open branch holds is not an attempt (REQ-LEASE-3).
  if (outcome.outcome === 'leased') return [outcome];
  // The outcome keeps its own detail (a NEEDS_HUMAN question, SPLIT child IDs, REQ-LINEAR-33); byHand marks the run.
  recordPollAttempt(repo, { issue: issue.id, outcome: outcome.outcome, detail: outcome.detail, byHand: true });
  return [outcome, ...filingFailed(await fileFollowUps({ repo, project, config, client, log, base, capacityFn, keelRoot }))];
}

/**
 * Each issue with the prerequisites it waits on (`prerequisiteWaits`): the open ones its text names added to `blockedBy`
 * (REQ-LINEAR-26), so it waits like a `blocks` relation (REQ-LINEAR-20), and the completed ones of this project that
 * no commit of base names in `unmergedPrereqs` (REQ-LINEAR-65). An open issue in the list is open; any other is read
 * once per poll (`states`), and whether base names a prerequisite once per poll too (`merged`). An identifier Linear
 * cannot read is logged and not waited on: the catch is REQ-LINEAR-26's, so a typo cannot hold an issue forever.
 */
async function withPrerequisites(issues, { client, log, states, merged, repo, base, project }) {
  const openIds = new Set(issues.map((i) => i.id));
  // The HTTP client reads a state with its project; an in-memory client with `stateType` only gives no project, so a
  // completed prerequisite of it holds nothing, as before REQ-LINEAR-65.
  const read = client.issueState ? (id) => client.issueState(id) : async (id) => ({ state: await client.stateType(id) });
  const readState = async (id) => {
    if (!states.has(id)) {
      try {
        states.set(id, await read(id));
      } catch (e) {
        if (networkFailure(e)) throw e; // no network is no typo: stop the poll (REQ-LINEAR-40)
        states.set(id, { error: e.message });
      }
    }
    return states.get(id);
  };
  const isMerged = (id) => {
    if (!merged.has(id)) merged.set(id, mergedCommit(repo, base, id) !== null);
    return merged.get(id);
  };
  const out = [];
  for (const issue of issues) {
    const waits = await prerequisiteWaits(issue, { openIds, project, readState, isMerged, log });
    const open = waits.filter((w) => w.why !== UNMERGED).map((w) => w.id);
    const unmerged = waits.filter((w) => w.why === UNMERGED).map((w) => w.id);
    out.push(
      waits.length
        ? {
            ...issue,
            blockedBy: [...new Set([...(issue.blockedBy ?? []), ...open])],
            ...(unmerged.length ? { unmergedPrereqs: unmerged } : {}),
          }
        : issue,
    );
  }
  return out;
}

/**
 * `--project` wins; otherwise the repo's own keel.json names its Linear project (REQ-LINEAR-10). A `--project`
 * that differs from that `linearProject` is a usage error: it would build another project's issues in this repo
 * (REQ-LINEAR-34). With neither, the error names `command`, the command that asked (`gate`, `check-card`, `run`), and
 * `poll` when none is passed.
 */
export function resolveProject(explicit, config, repo = '.', command = 'poll') {
  const own = config.linearProject;
  if (explicit && own && explicit !== own)
    throw new UsageError(
      `--project ${JSON.stringify(explicit)} differs from "linearProject" ${JSON.stringify(own)} in the keel.json of ${repo}; run keel poll in that project's repo, or drop --project`,
    );
  const project = explicit ?? own;
  if (!project) throw new UsageError(`${command} needs --project <name> or "linearProject" in keel.json`);
  return project;
}

/**
 * `keel poll` (REQ-LINEAR-1..8): pick up to `limit` issues not yet attempted for this repo, run each
 * through Keel, report the outcome back to Linear, and record every attempt so a later poll does not
 * repeat it. Returns one result per issue attempted this call, or `[{ outcome: 'none' }]` when no
 * eligible issue remains.
 */
export async function poll({
  repo,
  project,
  client,
  config,
  base = 'HEAD',
  pr = false,
  merge = false,
  log = () => {},
  // Lines printed as they are, with no `keel: ` prefix (REQ-POLL-4's held line).
  out = (line) => process.stderr.write(`${line}\n`),
  runFn = run,
  // The refine turn belongs to a real run: a test that injects `runFn` injects `refineFn` too (REQ-LINEAR-32).
  refineFn = runFn === run ? refineIssue : null,
  // Plan windows are read for a real run only: a test that injects `runFn` injects `planFn` too (REQ-PLAN-3).
  planFn = runFn === run ? readPlan : null,
  // Dependabot gating is independent of Linear issue building; tests may inject either function separately
  // (REQ-LINEAR-53).
  gateFn = gateHead,
  // The workspace's issue count is read for a real run only: a test that injects `runFn` injects `capacityFn` too
  // (REQ-LINEAR-37).
  capacityFn = runFn === run ? () => client.capacity() : null,
  // Closed issues are archived through the Linear client (REQ-LINEAR-39); linearHttpClient always can. An in-memory
  // client without `archiveClosed` (a test fake of other behavior) archives nothing; tests of archiving inject `archiveFn`.
  archiveFn = client.archiveClosed ? () => client.archiveClosed() : null,
  limit = 1,
  issue: only = null,
  fileOnly = false,
  // Follow-ups on Keel's own code go to the project this checkout's keel.json names (REQ-LINEAR-48).
  keelRoot = KEEL_ROOT,
}) {
  // A project that is not this repo's stops before Linear is read or a worktree made (REQ-LINEAR-34).
  resolveProject(project, config, repo);
  // Work a check outside Keel left in the repo's KEEL_FOLLOWUP joins the queue with no source, and the file goes, so a
  // later poll does not queue it again (REQ-LINEAR-62).
  const inbox = takeFollowUps(repo);
  if (inbox.length) {
    queueFollowUps(repo, null, inbox);
    log(`queued ${inbox.length} follow-up(s) from KEEL_FOLLOWUP in ${repo}`);
  }
  // File the queued follow-ups and stop: no issue is built, commented on, or recorded (REQ-LINEAR-31).
  // Stale open issues are canceled, then closed issues stop counting toward Linear's limit before anything is filed
  // (REQ-LINEAR-57, REQ-LINEAR-39).
  const archived = [...(await cancelStale(client, config, log)), ...(await archiveClosed(archiveFn, log))];
  if (fileOnly)
    return [...archived, ...filingFailed(await fileFollowUps({ repo, project, config, client, log, base, capacityFn, keelRoot }))];
  const results = [...archived];
  const prereqStates = new Map(); // prerequisite states read this poll (REQ-LINEAR-26)
  const prereqMerged = new Map(); // whether base names a completed prerequisite, read this poll (REQ-LINEAR-65)
  const deferredNow = new Set(); // issues this poll deferred (REQ-LINEAR-19)
  const red = redMain(repo); // a red main nightly holds the build queue to its fix (REQ-POLL-4)
  let heldSaid = false;
  const leasedNow = new Set(); // issues whose paths an open branch holds (REQ-LEASE-3)
  // Self-merges whose checks were pending at an earlier poll go first; none waits on CI here (REQ-MERGE-2).
  if (merge) results.push(...(await finishSelfMerges({ repo, config, client, log })));
  results.push(...filingFailed(await fileFollowUps({ repo, project, config, client, log, base, capacityFn, keelRoot }))); // what an earlier poll could not file
  await rebuildConflicts({ repo, client, log, project, config, base, gateFn });
  // A keel draft that sits green holds its path lease with no owner action in sight: name it (REQ-POLL-5).
  await flagStuckDrafts({ repo, client, log, base });
  // Dependabot PRs where keel/gate is required get it, so their auto-merge can go through (REQ-LINEAR-53).
  results.push(...gateDependabot({ repo, config, log, gateFn }));
  if (only) {
    const budget = overBudget({ repo, config, log });
    const plan = budget ? {} : planCheck({ config, log, planFn });
    const stop = budget ?? plan.stop;
    return [
      ...results,
      ...(stop
        ? [stop]
        : await pollOne({
            repo,
            project,
            client,
            config,
            base,
            pr: pr || merge,
            merge,
            log,
            runFn,
            refineFn,
            only,
            reserved: plan.reserved,
            capacityFn,
            keelRoot,
          })),
    ];
  }
  for (let i = 0; i < limit; i++) {
    const budget = overBudget({ repo, config, log });
    const plan = budget ? {} : planCheck({ config, log, planFn });
    const stop = budget ?? plan.stop;
    if (stop) {
      results.push(stop);
      break;
    }
    const issues = await withPrerequisites(await client.listIssues(project), {
      client,
      log,
      states: prereqStates,
      merged: prereqMerged,
      repo,
      base,
      project,
    });
    // While main is red, only its open fix issue and what that waits on are built; the fix closed ends the hold (REQ-POLL-4).
    const fix = red && issues.find((x) => x.id === red.issue);
    if (fix && !heldSaid) {
      out(`keel poll: held: main red since ${red.sha.slice(0, 7)} (${red.issue}); building only ${red.issue}`);
      heldSaid = true;
    }
    const eligible = fix ? redMainQueue(issues, fix) : issues;
    const attempted = attemptedIssueIds(repo);
    // A notKeel issue that no longer reads as human work, as when a keel block was added, is picked again (REQ-LINEAR-25).
    const triaged = notKeelIssueIds(repo);
    for (const i of issues) if (triaged.has(i.id) && !notKeelReason(i)) attempted.delete(i.id);
    // A skipped issue whose text now maps to a card, as when its keel block was fixed, is picked again (REQ-LINEAR-46).
    const unmapped = skippedIssueIds(repo);
    for (const i of issues) if (unmapped.has(i.id) && mapsToCard(i)) attempted.delete(i.id);
    // A blocked or failed issue whose keel block a person corrected since is picked again (REQ-LINEAR-67).
    for (const i of issues) if (attempted.has(i.id) && correctedSinceStop(repo, i)) attempted.delete(i.id);
    const skipped = new Map();
    const waits = new Map();
    const human = new Map();
    let issue;
    for (;;) {
      issue = pickIssue(
        eligible,
        new Set([...attempted, ...deferredNow, ...leasedNow, ...human.keys()]),
        (id, reason) => skipped.set(id, reason),
        (id, blockers) => waits.set(id, blockers),
        (id, why) => human.set(id, why),
      );
      if (!issue) break;
      const held = cardLease(repo, base, cardFromIssue(issue), log);
      if (!held.length) break;
      // An open branch changes the same files: pass over this issue, unrecorded, until that branch merges (REQ-LEASE-3).
      log(`${issue.id} waits for path lease: ${describeConflicts(held)}`);
      leasedNow.add(issue.id);
    }
    for (const [id, blockers] of waits) log(`${id} waits for ${blockers.join(', ')}`);
    for (const [id, reason] of skipped) {
      await client.comment(id, `Skipped by keel poll: ${reason}`);
      recordPollAttempt(repo, { issue: id, outcome: 'skipped', detail: reason });
    }
    for (const [id, { category, match }] of human) {
      await client.comment(
        id,
        `keel: not picked: this issue reads as a ${category} ("${match}"), not a code task, so no model was paid to say so. To have Keel build it anyway, add a \`keel\` block (kind: …) to the description or run \`keel poll --issue ${id}\`.`,
      );
      recordPollAttempt(repo, { issue: id, outcome: 'notKeel', detail: { category, match } });
    }
    if (!issue) {
      results.push({ outcome: 'none' });
      break;
    }
    const outcome = await runOne({ repo, base, pr, merge, log, config, client, issue, project, runFn, refineFn, reserved: plan.reserved });
    // A refined card whose paths an open branch holds waits, unrecorded, like any leased issue (REQ-LEASE-3): it is
    // not an attempt, so it uses no `limit` slot and the poll picks the next issue.
    if (outcome.outcome === 'leased') {
      leasedNow.add(issue.id);
      i -= 1;
      continue;
    }
    recordPollAttempt(repo, { issue: issue.id, outcome: outcome.outcome, detail: outcome.detail });
    // A deferred issue is retried by the next poll, not again in this one: move on to other work (REQ-LINEAR-19).
    if (outcome.outcome === 'deferred') deferredNow.add(issue.id);
    results.push(outcome, ...filingFailed(await fileFollowUps({ repo, project, config, client, log, base, capacityFn, keelRoot })));
    // A card deferred by the card checks paid for no build: it uses no `limit` slot (REQ-LINEAR-44, REQ-CARD-15).
    if (outcome.outcome === 'deferred' && outcome.detail?.missing) i -= 1;
  }
  return results;
}
