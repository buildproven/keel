import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { awakeNow, suspendedNow } from './awake.js';
import { tmpdir } from 'node:os';
import { CHANGED_PATHS, checkEnv, testWorkerEnv } from './env.js';
import { linkedDirs } from './config.js';
import { outLine, reviewStage, signInFixes, testEditStage } from './review.js';
import { stateDir } from './ledger.js';
import { nodeBin } from './node-bin.js';
import { holdGateLock } from './run-lock.js';
import { OPEN_HOLD_MS, cpuIdleShare, fixedSlots, slotsInUse, withGateSlot } from './slots.js';
import { testScope } from './test-scope.js';
import { recordGateTimes, timingLine } from './timing.js';
import {
  COMMAND_TIMEOUT_SEC,
  addedLines,
  changedFiles,
  exec,
  fileMode,
  git,
  isDirty,
  mainWorktree,
  revParse,
  sh,
  showBlob,
  showFile,
  trackedContentDirty,
  sharedWorktree,
  withTempWorktree,
} from './git.js';
import {
  commandTestGlobs,
  coversAny,
  findBypassMarkers,
  findSkipMarkers,
  fold,
  locksAny,
  lockfileIntegrityProblems,
  matchesAny,
  outOfCardScope,
  PROSE,
  pyprojectToolSectionsChanged,
  packageToolConfigChanged,
  scriptPaths,
  scriptWalk,
  scriptsAppendOnly,
  scriptsChanged,
  testShape,
} from './scan.js';
import { workflowWeakened } from './workflow.js';
import { RUNNABLE_TEST } from './glob.js';

const NOT_A_TEST_RESULT = new Set([126, 127]); // command not executable / not found
const tail = (s, n = 2000) => (s.length > n ? `…${s.slice(-n)}` : s);
const fail = (name, rule, extra = {}) => ({ name, pass: false, problems: [{ rule, ...extra }] });
/** A run that no stage reads as a result and that no retry repeats: host-slept (REQ-GATE-122) or node-replaced (REQ-GATE-123). */
const noVerdict = (r) => Boolean(r?.hostSlept || r?.nodeReplaced);
/**
 * A run that is no test result: stopped at its limit, no exit code, a command that could not run, host-slept
 * (REQ-GATE-122), or run with this process's node deleted (REQ-GATE-123).
 */
export const inconclusive = (r) => r.timedOut || r.code === null || NOT_A_TEST_RESULT.has(r.code) || noVerdict(r);
/** Why an install (REQ-GATE-16) failed, as `{ rule, detail? }`: a timeout is `install-timeout`, not a failed install (REQ-GATE-68). */
export const installProblem = (r) =>
  r.timedOut
    ? { rule: 'install-timeout', detail: `install ran past its ${COMMAND_TIMEOUT_SEC} s limit of awake time and was stopped (REQ-GATE-67)` }
    : { rule: 'install-failed' };
/** A stage that failed because its checkout's install failed (REQ-GATE-16, -68), with the install's output. */
function installFailed(name, r) {
  const { rule, ...extra } = installProblem(r);
  return { ...fail(name, rule, extra), output: tail(r.out) };
}

/**
 * Where shared dirs come from: the repo, then its main worktree when the repo is a linked worktree (REQ-GATE-48). Only a
 * linked worktree (or a submodule) has a `.git` file; a `.git` directory makes the repo its own main worktree, so no git
 * process is started for it: every gate checkout and worker worktree is prepared here.
 */
const sharedRoots = (from) => {
  const dotGit = join(from, '.git');
  // lstat, not stat: a `.git` symlink is not a main worktree's own directory, whatever it points to; git resolves it.
  return existsSync(dotGit) && !lstatSync(dotGit).isDirectory() ? [from, mainWorktree(from)] : [from];
};

/** Symlink shared dependency dirs (node_modules, .venv) so temp checkouts can run tests. */
export function linkShared(from, to, dirs) {
  const roots = sharedRoots(from);
  for (const d of dirs) {
    const src = roots.map((r) => resolve(r, d)).find((p) => existsSync(p));
    if (src && !existsSync(join(to, d))) symlinkSync(src, join(to, d));
  }
}

/** shareDirs that keel.json writes and neither the repo nor its main worktree has, so no checkout could run (REQ-GATE-49). */
function missingShared(repo, config) {
  if (!config.shareDirsRequired) return [];
  const roots = sharedRoots(repo);
  return linkedDirs(config).filter((d) => !roots.some((r) => existsSync(resolve(r, d))));
}

/**
 * The lockfiles that say what a linked dependency dir holds (REQ-GATE-70), by the dir's name; each sits beside the dir.
 * Language knowledge, as defaults are: the core only compares paths.
 */
const DEPENDENCY_LOCKS = {
  node_modules: ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'],
  '.venv': ['uv.lock', 'poetry.lock', 'Pipfile.lock', 'pdm.lock', 'requirements.txt'],
  venv: ['uv.lock', 'poetry.lock', 'Pipfile.lock', 'pdm.lock', 'requirements.txt'],
};

/**
 * Lockfiles the candidate changed whose dependency dir the gate would link from the repo (REQ-GATE-70): without
 * `install`, the checks would run on the packages installed for the old lockfile, so the change goes untested.
 */
function changedDependencies(repo, config, changed) {
  const roots = sharedRoots(repo);
  const paths = changed.map((f) => f.path);
  return linkedDirs(config)
    .filter((d) => roots.some((r) => existsSync(resolve(r, d))))
    .flatMap((d) => (DEPENDENCY_LOCKS[basename(d)] ?? []).map((lock) => ({ dir: d, path: join(dirname(d), lock) })))
    .filter(({ path }) => paths.includes(path));
}

/**
 * Make a fresh checkout runnable: install from the committed manifest when `install` is set, else link the
 * shared dirs (REQ-GATE-16). Returns the failed install result, or null.
 */
export function prepareCheckout(repo, dir, config) {
  if (!config.install) {
    linkShared(repo, dir, linkedDirs(config));
    return null;
  }
  const r = shell(config.install, dir, config);
  return r.code === 0 ? null : r;
}

/** Write a file inside root; refuse, before creating anything, paths that resolve outside it or land on a symlink (REQ-GATE-12). */
export function writeInside(root, rel, write) {
  const realRoot = `${realpathSync(root)}${sep}`;
  const target = join(root, rel);
  let existing = dirname(target);
  while (!existsSync(existing)) existing = dirname(existing);
  if (!`${realpathSync(existing)}${sep}`.startsWith(realRoot)) return `path escapes checkout: ${rel}`;
  mkdirSync(dirname(target), { recursive: true });
  if (!`${realpathSync(dirname(target))}${sep}`.startsWith(realRoot)) return `path escapes checkout: ${rel}`;
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) return `target is a symlink: ${rel}`;
  write(target);
  return null;
}

const needsProof = (card) => ['bug', 'feature'].includes(card.kind);
/** A GitHub Actions workflow file; `keel check-card` reads the same pattern (REQ-GATE-71, REQ-CARD-30). */
export const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The card names `path` as a place to change (REQ-GATE-43): its paths cover it (REQ-GATE-94), or its text names the path or file name. */
const names = (card, path) =>
  coversAny(path, card.paths) ||
  new RegExp(`(^|[^\\w./-])(${escapeRe(path)}|${escapeRe(basename(path))})(?![\\w/-]|\\.\\w)`).test(card.text ?? '');

const WORD = /[\p{L}\p{N}_]+/gu;
const words = (s) => new Set((s.match(WORD) ?? []).map((w) => w.toLowerCase()));

/**
 * Whether the card names the behavior a renamed test title now states (REQ-GATE-91): the new title has at least one
 * word the old one lacks, and the card text has every such word (letter case folded).
 */
export function cardNamesRename(card, before, after) {
  const old = words(before);
  const added = [...words(after)].filter((w) => !old.has(w));
  const text = words(card.text ?? '');
  return added.length > 0 && added.every((w) => text.has(w));
}

/**
 * Pair each base test name the head lacks with its own new head name that `renames(old, new)` allows (REQ-GATE-91), as a
 * whole: when a later name needs a head name an earlier one took, the earlier one moves to another it fits (augmenting
 * paths), so a pairing is found whenever one exists. Returns `{ pairs }` in base order, or `{ unpaired }`: the first name
 * that cannot pair.
 */
function pairRenames(missing, left, renames) {
  const fits = missing.map((m) => left.map((n) => renames(m, n)));
  const owner = left.map(() => -1); // the missing name each head name is paired with
  const place = (i, seen) => {
    for (let k = 0; k < left.length; k++) {
      if (!fits[i][k] || seen.has(k)) continue;
      seen.add(k);
      if (owner[k] < 0 || place(owner[k], seen)) {
        owner[k] = i;
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < missing.length; i++) if (!place(i, new Set())) return { unpaired: missing[i] };
  return { pairs: missing.map((m, i) => [m, left[owner.indexOf(i)]]) };
}

/**
 * Why the head file may check less than the base file (REQ-GATE-44), or null: a modified file that keeps every test name,
 * adds no skip marker, and has no fewer assertions. `needTests`: the base file must have a test to compare. With
 * `renames` (an approved allowEdits file, REQ-GATE-91), a base test name the head lacks may pair with one new head name
 * for which `renames(old, new)` holds; each pair is pushed to `renamed`.
 */
function shapeBlocker(f, { repo, from, head }, needTests, renames = null, renamed = []) {
  if (f.status !== 'M') return 'only a modified test file can be proved; a deleted, renamed, or type-changed one cannot';
  const before = testShape(showFile(from, f.path, repo) ?? '', f.path);
  const after = testShape(showFile(head, f.path, repo) ?? '', f.path);
  if (needTests && !before.tests.length) return 'no test found in the base file to compare';
  const left = [...after.tests];
  const missing = [];
  for (const name of before.tests) {
    const k = left.indexOf(name);
    if (k < 0) missing.push(name);
    else left.splice(k, 1);
  }
  // Kept names pair first, so a rename never takes a name a kept test needs.
  const paired = pairRenames(missing, left, renames ?? (() => false));
  if (paired.unpaired !== undefined) return `test removed or renamed: ${paired.unpaired}`;
  renamed.push(...paired.pairs);
  if (after.assertions < before.assertions) return `assertions drop from ${before.assertions} to ${after.assertions}`;
  if (after.skips > before.skips) return 'a skip marker was added';
  return null;
}

/** The proof text of an approved allowEdits edit, naming each test rename the card allowed (REQ-GATE-91). */
const renameProof = (proof, renamed) =>
  renamed.length ? `${proof}; renamed ${renamed.map(([a, b]) => `"${a}" to "${b}"`).join(', ')}, which the card names` : proof;

/**
 * Why an edit to an existing test file cannot be proved non-weakening (REQ-GATE-44), or null when it may go on to the
 * per-file red proof and the cross-family verdict: a modified file of a bug or feature card, with `testFilesCommand`
 * and `approveAllowEdits` set, that keeps every test name, adds no skip marker, and has no fewer assertions.
 */
function testEditBlocker(f, ctx) {
  const { card, config } = ctx;
  if (f.status !== 'M') return 'only a modified test file can be proved; a deleted, renamed, or type-changed one cannot';
  if (!needsProof(card)) return 'only a bug or feature card has a red proof for an edited test';
  if (!config.approveAllowEdits) return 'approveAllowEdits is off';
  if (!config.testFilesCommand) return 'needs testFilesCommand to prove the edited file fails on base by itself';
  return shapeBlocker(f, ctx, true);
}

// A relative module specifier after `from`, `import`, `import(`, or `require(` (REQ-GATE-92).
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\1/g;
const SOURCE_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx', '.json'];

/**
 * The base file a relative specifier from `test` names, or null (REQ-GATE-92): the path itself, with a JS/TS extension,
 * a `.js`-style name for TypeScript source, or an `index` file.
 */
function resolveImport(test, spec, files) {
  const p = posix.normalize(posix.join(posix.dirname(test), spec));
  if (p.startsWith('../')) return null;
  const ts = /\.[mc]?js$/.test(p) ? [p.replace(/js$/, 'ts'), p.replace(/js$/, 'tsx')] : [];
  const candidates = [p, ...SOURCE_EXTS.map((e) => p + e), ...ts, ...SOURCE_EXTS.map((e) => `${p}/index${e}`)];
  return candidates.find((c) => files.has(c)) ?? null;
}

/**
 * Whether a deleted test file goes with its code (REQ-GATE-92, REQ-GATE-93): `{ imports }`, every repo file it imports or
 * requires by a relative path on the merge base, when each is deleted in the diff too; else `{ why }`.
 */
function deletedWithCode(f, { repo, from, head, changed }) {
  const files = new Set(git(['ls-tree', '-r', '-z', '--name-only', from], repo).split('\0'));
  const text = showFile(from, f.path, repo) ?? '';
  const imports = [...new Set([...text.matchAll(RELATIVE_IMPORT)].map((m) => resolveImport(f.path, m[2], files)).filter(Boolean))].sort();
  if (!imports.length) return { why: 'a deleted test file that imports no relative repo file cannot be proved' };
  const deleted = new Set(changed.filter((c) => c.status === 'D').map((c) => c.path));
  const kept = imports.filter((p) => !deleted.has(p));
  if (kept.length) return { why: `a deleted test file is proved only with its code; still on head: ${kept.join(', ')}` };
  // The diff the gate reads has no renames, so a moved file is a delete there; git's rename detection finds the move.
  const moved = movedFiles(from, head, repo);
  const gone = imports.filter((p) => moved.has(p)).map((p) => `${p} to ${moved.get(p)}`);
  if (gone.length) return { why: `a deleted test file is proved only with its code; moved: ${gone.join(', ')}` };
  return { imports };
}

/** Each file `git diff -M` reads as renamed from `from` to `head`: old path to new path (REQ-GATE-93). */
function movedFiles(from, head, repo) {
  const parts = git(['diff', '--name-status', '-z', '-M', from, head], repo).split('\0');
  const moved = new Map();
  // `-M` without `-C` gives `R<score> old new` for a rename and `<status> path` for anything else.
  for (let i = 0; i + 1 < parts.length;) {
    const rename = parts[i][0] === 'R';
    if (rename) moved.set(parts[i + 1], parts[i + 2]);
    i += rename ? 3 : 2;
  }
  return moved;
}

const deletedProof = (path, imports) => `deleted with its code: ${path} (${imports.join(', ')})`;

const NEW_VERIFICATION = 'card paths mark it (new) and neither the merge base nor the base holds its name in any letter case';

/**
 * Why an added verification file the card marks `(new)` stays locked (REQ-GATE-71), or null: a workflow could report a
 * required check name (REQ-GATE-43) and `keel.json` is the gate's own policy, so both stay locked; so does a name the
 * merge base or the base already holds in any letter case, since the add then replaces a file that defines passing.
 */
function newVerificationBlocker(path, { repo, base, from }) {
  if (WORKFLOW.test(path)) return 'a new workflow can report a required check name; only an edit to an existing one can be proved';
  if (fold(path) === 'keel.json') return 'keel.json is the gate policy; a card cannot add it';
  for (const ref of new Set([from, base]))
    if (
      git(['ls-tree', '-r', '-z', '--name-only', ref], repo)
        .split('\0')
        .some((p) => fold(p) === fold(path))
    )
      return `${ref === from ? 'the merge base' : 'the base'} already holds ${path} in some letter case; only a file new to both may be added`;
  return null;
}

/** The commands whose runner files stay locked (REQ-GATE-4): every check and the test, test-files, and held-out commands. */
export const gateCommands = (config) =>
  [...Object.values(config.checks ?? {}), config.testCommand, config.testFilesCommand, config.heldOutCommand].filter(Boolean);

/**
 * The runner files `commands` run through the root `package.json` scripts at any of `refs`, letter case folded
 * (REQ-GATE-4, REQ-GATE-40). `keel check-card` reads the same set at the base (REQ-CARD-16), so it warns before a build
 * that the gate would fail on `runner-script-changed`.
 */
export function runnerFiles(repo, refs, commands) {
  return new Set([...new Set(refs)].flatMap((ref) => scriptPaths(showFile(ref, 'package.json', repo), commands)).map(fold));
}

const APPROVED_SHAPE = 'approved allowEdits (REQ-RUN-30) keeps every test name, assertion, and skip marker count';

function staticChecks(ctx) {
  const { repo, base, from, head, card, config, changed } = ctx;
  const isTest = (p) => matchesAny(p, config.testGlobs);
  // An allowEdits path the other family approved before the edit (REQ-RUN-30) is still proved after it (REQ-GATE-44).
  const approved = (p) => matchesAny(p, card.approvedEdits ?? []);
  const allowed = (p) => matchesAny(p, card.allowEdits) && !approved(p);
  const commands = gateCommands(config);
  // Runner files either side calls stay locked (REQ-GATE-40): the base may call a file the branch's fork point did not.
  const runners = runnerFiles(repo, [from, base], commands);
  const lines = addedLines(from, head, repo);
  const lockfileBefore = showFile(from, 'package-lock.json', repo);
  const lockfileAfter = showFile(head, 'package-lock.json', repo);
  const locked = [];
  const relaxed = []; // locked files whose edit is proved non-weakening (REQ-GATE-42..44)
  const testEdits = [];
  /** Lock `problem` unless `why` is null (the edit is proved), in which case record the proof. */
  const lockUnless = (problem, why, proof) => {
    if (why === null) relaxed.push({ path: problem.path, rule: problem.rule, proof });
    else locked.push({ ...problem, ...(why ? { why } : {}) });
  };
  for (const f of changed) {
    if (f.status !== 'D' && ['120000', '160000'].includes(fileMode(head, f.path, repo)))
      locked.push({ rule: 'unsupported-mode', path: f.path });
    // A human allowEdits path stays exempt (REQ-GATE-4); a test deleted with its code still records why (REQ-GATE-92).
    const gone = isTest(f.path) && f.status === 'D' && matchesAny(f.path, card.allowEdits) ? deletedWithCode(f, ctx) : null;
    if (allowed(f.path)) {
      if (gone?.imports) relaxed.push({ path: f.path, rule: 'existing-test-changed', proof: deletedProof(f.path, gone.imports) });
      continue;
    }
    if (isTest(f.path) && f.status !== 'A') {
      const problem = { rule: 'existing-test-changed', path: f.path, status: f.status };
      if (gone) {
        // An approved allowEdits test deleted with every file it imports leaves nothing to test (REQ-GATE-92, REQ-GATE-93).
        lockUnless(problem, gone.imports ? null : gone.why, gone.imports && deletedProof(f.path, gone.imports));
      } else if (approved(f.path)) {
        // Another family approved this file (REQ-RUN-30), so a test whose title the card's change makes wrong may be
        // renamed (REQ-GATE-91); the counts, and with testFilesCommand the proof and verdict, still hold.
        const renamed = [];
        const why = shapeBlocker(f, ctx, false, (a, b) => cardNamesRename(card, a, b), renamed);
        const proved = why === null && needsProof(card) && Boolean(config.testFilesCommand);
        lockUnless(problem, why, renameProof(proved ? 'pending test-edit-proof and test-edits' : APPROVED_SHAPE, renamed));
        if (proved) testEdits.push(f.path);
      } else {
        const why = testEditBlocker(f, ctx);
        lockUnless(problem, why, 'pending test-edit-proof and test-edits');
        if (why === null) testEdits.push(f.path);
      }
    }
    if (locksAny(f.path, config.verificationPaths)) {
      // A workflow the card names may change when it only adds (REQ-GATE-43); a file the card marks new may be added
      // (REQ-GATE-71); any other verification file stays locked.
      const added = f.status === 'A' && (card.newPaths ?? []).includes(f.path);
      const named = WORKFLOW.test(f.path) && names(card, f.path);
      const why = added
        ? newVerificationBlocker(f.path, ctx)
        : !named
          ? undefined
          : f.status !== 'M'
            ? 'only an edit to an existing workflow can be proved'
            : workflowWeakened(showFile(from, f.path, repo), showFile(head, f.path, repo), commands);
      lockUnless(
        { rule: 'verification-file-changed', path: f.path, status: f.status },
        why,
        added ? NEW_VERIFICATION : 'workflow keeps every base job, step, needs, if, and check name',
      );
    }
    if (runners.has(fold(f.path))) locked.push({ rule: 'runner-script-changed', path: f.path, status: f.status });
    if (fold(basename(f.path)) === 'package.json' && scriptsChanged(showFile(from, f.path, repo), showFile(head, f.path, repo))) {
      // Only the root package.json holds the scripts the test command runs (REQ-GATE-42).
      const why =
        f.path === 'package.json'
          ? scriptsAppendOnly(showFile(from, f.path, repo), showFile(head, f.path, repo), [config.testCommand], config.testGlobs)
          : undefined;
      lockUnless({ rule: 'package-scripts-changed', path: f.path }, why, 'append-only test files');
    }
    if (fold(basename(f.path)) === 'package.json' && packageToolConfigChanged(showFile(from, f.path, repo), showFile(head, f.path, repo)))
      locked.push({ rule: 'package-tool-config-changed', path: f.path });
    if (
      fold(basename(f.path)) === 'pyproject.toml' &&
      !locksAny(f.path, config.verificationPaths) &&
      pyprojectToolSectionsChanged(showFile(from, f.path, repo), showFile(head, f.path, repo))
    )
      locked.push({ rule: 'verification-file-changed', path: f.path, status: f.status });
  }
  const code = lines.filter((l) => !PROSE.has(extname(l.path)) && !matchesAny(l.path, config.bypassAllow));
  const scope = outOfCardScope(
    changed.map((f) => f.path),
    card,
    config.generated,
  );
  ctx.testEdits = testEdits;
  return [
    { name: 'locked', problems: locked, ...(relaxed.length ? { relaxed } : {}) },
    ...(lockfileAfter === null
      ? []
      : [
          {
            name: 'lockfile-integrity',
            problems: lockfileIntegrityProblems(lockfileBefore, lockfileAfter),
          },
        ]),
    { name: 'skip-markers', problems: findSkipMarkers(lines.filter((l) => isTest(l.path))) },
    { name: 'bypass', problems: findBypassMarkers(code) },
    { name: 'scope', problems: scope.map((path) => ({ rule: 'out-of-scope', path })) },
  ].map((r) => ({ ...r, pass: r.problems.length === 0 }));
}

/** Where a repo says its pushes or CI run gitleaks (REQ-GATE-72): the hooks, workflows, and scripts that may name it. */
const SECRET_SCAN_PLACES = [
  '.husky',
  '.githooks',
  '.github/workflows',
  'lefthook.yml',
  '.pre-commit-config.yaml',
  'scripts',
  'package.json',
];

/** Whether the repo at `ref` runs gitleaks in a hook, in CI, or by a script; `.gitleaks.toml` alone says so (REQ-GATE-72). */
function runsGitleaks(ref, repo) {
  if (showFile(ref, '.gitleaks.toml', repo) !== null) return true;
  return exec('git', ['grep', '-q', '-i', '-I', 'gitleaks', ref, '--', ...SECRET_SCAN_PLACES], repo).status === 0;
}

/** `{ rule, path, line, detail }` for each leak in gitleaks' JSON report; the secret itself is redacted (REQ-GATE-72). */
const leakProblems = (report) =>
  report.map((l) => ({
    rule: 'secret-detected',
    path: l.File,
    line: l.StartLine,
    detail: `${l.RuleID} in commit ${String(l.Commit).slice(0, 8)}`,
  }));

/**
 * The secret scan a repo's push hook or CI runs (REQ-GATE-72): `gitleaks detect` over `from..head` (the candidate's own
 * commits), with the config the base holds, so a candidate cannot loosen it. A secret-shaped value then fails the gate,
 * where the builder can fix it, not the push. A repo that never mentions gitleaks gets the same scan with gitleaks'
 * default rules (REQ-GATE-118); where gitleaks is not installed, it passes with a visible note (REQ-GATE-117).
 */
function secretsStage(ctx) {
  const { repo, base, from, head } = ctx;
  const named = runsGitleaks(base, repo) || showFile(head, '.gitleaks.toml', repo) !== null;
  const dir = mkdtempSync(join(tmpdir(), 'keel-secrets-'));
  try {
    const configRef = showFile(base, '.gitleaks.toml', repo) !== null ? base : head;
    const config = showFile(configRef, '.gitleaks.toml', repo);
    const reportPath = join(dir, 'report.json');
    if (config !== null) writeFileSync(join(dir, 'gitleaks.toml'), config);
    const args = [
      'detect',
      '--source',
      repo,
      ...(config !== null ? ['--config', join(dir, 'gitleaks.toml')] : []),
      `--log-opts=${from}..${head}`,
      '--no-banner',
      '--redact',
      '--report-format',
      'json',
      '--report-path',
      reportPath,
    ];
    const r = exec('gitleaks', args, repo);
    if (r.error?.code === 'ENOENT' && named)
      return fail('secrets', 'gitleaks-unavailable', {
        detail: 'this repo runs gitleaks, but it is not installed here: install it (brew install gitleaks)',
      });
    if (r.error?.code === 'ENOENT')
      return {
        name: 'secrets',
        pass: true,
        problems: [],
        note: {
          rule: 'gitleaks-unavailable',
          detail: 'gitleaks is not installed here, so no secret scan ran: install it (brew install gitleaks)',
        },
      };
    if (r.status === 0) return { name: 'secrets', pass: true, problems: [] };
    const found = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : [];
    if (r.status === 1 && found.length) return { name: 'secrets', pass: false, problems: leakProblems(found) };
    return fail('secrets', 'gitleaks-failed', { detail: tail(`${r.stdout}${r.stderr}`) });
  } finally {
    rmSync(dir, { recursive: true, force: true }); // the mkdtemp directory made above, nothing else
  }
}

/** Where the candidate left the base (REQ-GATE-40); the base itself when they share no history. */
function forkPoint(baseSha, head, repo) {
  const fork = exec('git', ['merge-base', baseSha, head], repo);
  return fork.status === 0 ? fork.stdout.trim() : baseSha;
}

/** The static stage alone on the committed HEAD (REQ-RUN-32): the same checks the gate runs first, in about 100 ms. */
export function staticStage({ repo, base, card, config }) {
  const head = revParse('HEAD', repo);
  const baseSha = revParse(base, repo);
  const from = forkPoint(baseSha, head, repo);
  return staticChecks({ repo, base: baseSha, from, head, card, config, changed: changedFiles(from, head, repo) });
}

/**
 * Configured commands run without secret-looking (REQ-RUN-12) or coding-agent (REQ-GATE-51) environment variables. The
 * test command, and a test-files or held-out command (`test: true`), runs to `testTimeoutSec` of awake time, every
 * other command to 900 s (REQ-GATE-75), and gets the gate's core share as its worker cap (REQ-SLOT-5). A `limitSec` sets
 * a shorter limit for one run: the held-out run on base (REQ-GATE-112).
 */
export function shell(command, dir, config, extraEnv = {}, { test = false, limitSec = null } = {}) {
  // REQ-GATE-74: the command writes its stdout and stderr straight to files, never to a pipe. A pipe holds only what
  // its reader has taken; the rest waits in the writer's memory and is lost when the writer ends first (a runner's
  // `process.exit`, `--test-force-exit`): on Linux CI the saved log kept 172 of 402 lines (BUI-2260). Node writes to a
  // file at once. The launcher (LAUNCHER) runs the command and stops what it leaves behind, as a closed pipe did.
  const files = mkdtempSync(join(tmpdir(), 'keel-out-'));
  const [stdout, stderr] = [join(files, 'stdout'), join(files, 'stderr')];
  try {
    const limits = [OUTPUT_MAX, OUTPUT_POLL_MS, LEFTOVER_GRACE_MS].map(String);
    const launch = [nodeBin(), '-e', LAUNCHER, `${DRIVER_MARK}=${process.pid}`, stdout, stderr, ...limits, command];
    const env = {
      ...checkEnv(process.env, config.workerEnvAllow),
      ...(isTestRun(command, config, test) ? testWorkerEnv(config) : {}),
      ...extraEnv,
    };
    const r = withDefaultSignals(() =>
      sh(`exec ${launch.map(quote).join(' ')}`, dir, { env, timeoutSec: limitSec ?? commandLimitSec(command, config, { test }) }),
    );
    // A run that failed or was stopped may leave a dev server it started holding its port (REQ-GATE-18); one that
    // passed stopped its own (a test runner closes its webServer). Only those are looked for: a lookup costs ~40 ms.
    if (r.code !== 0) stopListeners(dir);
    // The pipes hold only what the launcher printed itself: a crash of it, shown, never lost.
    return { ...r, out: `${readOutput(stdout)}${readOutput(stderr)}${r.out}` };
  } finally {
    rmSync(files, { recursive: true, force: true });
  }
}

/** The signals that end a gate at once while a configured command runs (REQ-GATE-110). */
const DRIVER_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/**
 * Run `fn`, a wait in spawnSync, with DRIVER_SIGNALS at their default action, then put back this process's listeners
 * (REQ-GATE-110). Node runs no listener inside spawnSync: one, such as the REQ-RUN-47 cleanup, holds a SIGTERM back until
 * the command ends, which kept a stopped games gate alive for the whole of a 90 min test run (BUI-2666). The default
 * action ends the gate at once, and its launcher, which watches the gate's pid, stops the command and removes the empty
 * GH_CONFIG_DIR that the cleanup would have removed. The listeners are read after the command's env is built, since
 * building it can add the cleanup's first listener.
 */
function withDefaultSignals(fn) {
  const held = DRIVER_SIGNALS.map((s) => [s, process.rawListeners(s)]);
  for (const [s] of held) process.removeAllListeners(s);
  try {
    return fn();
  } finally {
    for (const [s, listeners] of held) for (const l of listeners) process.on(s, l);
  }
}

/**
 * Stop what a command left listening on a port in its checkout `dir` (REQ-GATE-18), once it failed or timed out: a dev
 * server in a session or process group of its own (Playwright's `webServer`) is out of the launcher's reach (REQ-GATE-74)
 * and would hold the port that the retry, on the same checkout, needs. A process counts when its working directory is
 * in `dir`, a gate checkout only the gate's commands run in. Each gets SIGTERM, and SIGKILL `LEFTOVER_GRACE_MS` later.
 */
function stopListeners(dir) {
  const root = realpathSync(dir);
  const inside = (cwd) => cwd === root || cwd?.startsWith(`${root}${sep}`);
  const pids = (process.platform === 'linux' ? procListeners(inside) : lsofListeners(inside)).filter((pid) => pid !== process.pid);
  const signal = (pid, name) => {
    try {
      process.kill(pid, name);
      return true;
    } catch (err) {
      if (err.code === 'ESRCH') return false; // it ended by itself
      throw err;
    }
  };
  let left = pids.filter((pid) => signal(pid, 'SIGTERM'));
  for (const until = Date.now() + LEFTOVER_GRACE_MS; left.length && Date.now() < until; sleepMs(20))
    left = left.filter((pid) => signal(pid, 0));
  left.forEach((pid) => signal(pid, 'SIGKILL'));
}

/** Listening TCP sockets' processes whose working directory passes `inside`, read from lsof (macOS and other Unix). */
function lsofListeners(inside) {
  const lsof = (args) => {
    // -b and -w: no stat or readlink of each file, no warnings; it halves the ~40 ms a lookup takes on macOS.
    const r = exec('lsof', ['-nPbw', ...args, '-F', 'pn'], '/');
    const why = r.error?.message ?? (r.status !== 0 && r.stdout === '' ? r.stderr.trim() : '');
    if (why) throw new Error(`lsof could not look for a command's leftover listeners: ${why}`);
    if (r.status !== 0 && r.stdout === '') return []; // lsof exits 1, silent, when it finds nothing
    const found = [];
    for (const line of r.stdout.split('\n')) {
      if (line.startsWith('p')) found.push({ pid: Number(line.slice(1)), names: [] });
      else if (line.startsWith('n')) found.at(-1)?.names.push(line.slice(1));
    }
    return found;
  };
  const listening = lsof(['-iTCP', '-sTCP:LISTEN']).map((p) => p.pid);
  if (!listening.length) return [];
  return lsof(['-a', '-p', listening.join(','), '-d', 'cwd'])
    .filter((p) => p.names.some(inside))
    .map((p) => p.pid);
}

/** Listening TCP sockets' processes whose working directory passes `inside`, read from /proc (Linux, no lsof needed). */
function procListeners(inside) {
  // REQ-GATE-18: a process that ends while it is read, or one of another user, has nothing to read; that is no error.
  const read = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (['ENOENT', 'EACCES', 'ESRCH', 'EPERM'].includes(err.code)) return null;
      throw err;
    }
  };
  const sockets = new Set();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const row of (read(() => readFileSync(table, 'utf8')) ?? '').split('\n').slice(1)) {
      const cols = row.trim().split(/\s+/);
      if (cols[3] === '0A') sockets.add(`socket:[${cols[9]}]`); // 0A: TCP_LISTEN
    }
  }
  if (!sockets.size) return [];
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name) && inside(read(() => readlinkSync(`/proc/${name}/cwd`))))
    .filter((name) =>
      (read(() => readdirSync(`/proc/${name}/fd`)) ?? []).some((fd) => sockets.has(read(() => readlinkSync(`/proc/${name}/fd/${fd}`)))),
    )
    .map(Number);
}

/** The launcher's first argument, `keel-driver=<gate pid>` (REQ-GATE-110, REQ-CLI-24). */
export const DRIVER_MARK = 'keel-driver';
const OUTPUT_MAX = 64 * 1024 * 1024; // bytes kept of each output file, as the 64 MiB pipe buffer kept before (REQ-GATE-74)
const OUTPUT_POLL_MS = 250; // how often the output files are measured; a runaway writes at most this long past the limit
const LEFTOVER_GRACE_MS = 2000; // how long a process the launcher stops has after SIGTERM before SIGKILL

/**
 * The launcher of a configured command (REQ-GATE-74), run as `node -e LAUNCHER keel-driver=<gate pid> <stdout> <stderr>
 * <max> <pollMs> <graceMs> <command>` under the awake watchdog (REQ-GATE-67). It runs `/bin/sh -c <command>` in a process group of its own with
 * stdout and stderr in the two files, and fd 3 (the watchdog's note pipe) closed, so nothing the command starts holds it.
 * The whole group gets SIGTERM when a file passes `max` bytes (as the 64 MiB pipe buffer stopped a command before), when
 * the watchdog forwards a signal (its timeout), and when the command ends, since a process it left behind would
 * otherwise write to the file with no closed pipe to stop it; what is still in the group `graceMs` later gets SIGKILL.
 * After the command ends the launcher waits for the group to empty, at most `graceMs` and a little more (a zombie no
 * one reaps stays in it), then exits as the command did. A process that left the group (`setsid`) is out of reach.
 * Its first argument, `keel-driver=<gate pid>` (DRIVER_MARK), names the gate (REQ-GATE-110) and marks it for `keel doctor`
 * (REQ-CLI-24). Every `pollMs` it checks that the gate and its own parent, the watchdog, still run; when one is gone,
 * the group gets SIGTERM as above, and when the gate is gone, the launcher removes the gate's empty `keel-nogh-` dir
 * (GH_CONFIG_DIR, REQ-RUN-47) once the group is stopped, since the gate ended by the signal without its cleanup.
 */
const LAUNCHER = `
const { spawn } = require('node:child_process');
const { fstatSync, openSync, rmSync } = require('node:fs');
const { constants } = require('node:os');
const { basename } = require('node:path');
const [mark, outPath, errPath, max, pollMs, graceMs, command] = process.argv.slice(1);
const gate = Number(mark.slice(mark.indexOf('=') + 1));
const parent = process.ppid;
const gone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    if (e.code === 'ESRCH') return true;
    if (e.code === 'EPERM') return false; // it runs as another user
    throw e;
  }
};
// Under a nested gate its own watchdog waits less (REQ-GATE-113): twice the wait that watchdog gives a watchdog below it
// is above that one and below its own, and never more than graceMs.
const nested = Number(process.env.KEEL_NESTED_STOP_GRACE_MS);
const grace = nested > 0 ? Math.min(Number(graceMs), 2 * nested) : Number(graceMs);
let orphaned = false;
const out = openSync(outPath, 'w');
const err = openSync(errPath, 'w');
const child = spawn('/bin/sh', ['-c', command], { stdio: ['inherit', out, err, 'ignore'], detached: true });
const group = (signal) => {
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false; // the group is gone
    if (e.code === 'EPERM') return true; // a member we may not signal still runs
    throw e;
  }
};
let killer = null;
const stop = (signal) => {
  if (group(signal)) killer ??= setTimeout(() => group('SIGKILL'), grace);
};
const FORWARD = ['SIGTERM', 'SIGINT', 'SIGHUP'];
for (const s of FORWARD) process.on(s, () => stop(s));
const timer = setInterval(() => {
  if (!orphaned && (gone(gate) || process.ppid !== parent)) {
    orphaned = true;
    stop('SIGTERM');
  }
  if (fstatSync(out).size > Number(max) || fstatSync(err).size > Number(max)) stop('SIGTERM');
}, Number(pollMs));
child.on('exit', (code, signal) => {
  clearInterval(timer);
  for (const s of FORWARD) process.removeAllListeners(s);
  const done = () => {
    const gh = process.env.GH_CONFIG_DIR;
    if (gh && basename(gh).startsWith('keel-nogh-') && gone(gate)) rmSync(gh, { recursive: true, force: true });
    if (signal) process.kill(process.pid, signal);
    process.exit(signal ? 128 + constants.signals[signal] : code); // a signal Node ignores (SIGPIPE) exits as a shell reports it
  };
  stop('SIGTERM');
  const until = Date.now() + grace + 200;
  const wait = () => (group(0) && Date.now() < until ? setTimeout(wait, 20) : done());
  wait();
});
`;

/** A command's saved output (REQ-GATE-74): empty when it never opened, the first 64 MiB and a note when longer. */
function readOutput(path) {
  if (!existsSync(path)) return '';
  const size = statSync(path).size;
  if (size <= OUTPUT_MAX) return readFileSync(path, 'utf8');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(OUTPUT_MAX);
    const n = readSync(fd, buf, 0, OUTPUT_MAX, 0);
    return `${buf.subarray(0, n).toString('utf8')}\nkeel: output cut at ${OUTPUT_MAX} of ${size} bytes\n`;
  } finally {
    closeSync(fd);
  }
}
/** Whether a command is a test run: the test command, or a test-files or held-out run (REQ-GATE-75, REQ-SLOT-5). */
const isTestRun = (command, config, test) => test || command === config.testCommand;
/** The awake-time limit of a configured command (REQ-GATE-67, REQ-GATE-75). */
export const commandLimitSec = (command, config, { test = false } = {}) =>
  isTestRun(command, config, test) && config.testTimeoutSec ? config.testTimeoutSec : COMMAND_TIMEOUT_SEC;

/**
 * Whether a runner's output names the repo file `path` (REQ-GATE-33): the path as written, or under the checkout `dir`,
 * never as part of a longer path or name, so `test/unit/a.test.js` is not `test/a.test.js` or `test/data.test.js`.
 */
const namesPath = (out, path, dir) =>
  new RegExp(`(^|[^\\w./-]|${escapeRe(`${dir}/`)}|${escapeRe(`${realpathSync(dir)}/`)})${escapeRe(path)}(?![\\w./-])`, 'm').test(out);
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
/**
 * A test command for just `files` (REQ-GATE-10, REQ-GATE-33): each `{files}` becomes the shell-quoted paths. Red-proof
 * paths come from git and held-out paths from the private directory, never card text; a leading `-` gets `./`.
 */
const commandForFiles = (command, files) =>
  command.replaceAll('{files}', files.map((p) => quote(p.startsWith('-') ? `./${p}` : p)).join(' '));
const filesCommand = (config, files) => commandForFiles(config.testFilesCommand, files);
/** The held-out command, targeted only when heldOutCommand was omitted from keel.json (REQ-GATE-10, REQ-RUN-17). */
export const heldOutTestCommand = (config, files) =>
  config.heldOutFilesCommand ? commandForFiles(config.heldOutFilesCommand, runnableFiles(files)) : config.heldOutCommand;
/**
 * The files a runner should be given (REQ-GATE-64, REQ-GATE-66): the runnable test names, so a held-out helper such as
 * `test/heldout-x/curl.mjs` is copied but never run as its own test; every file when none has a runnable name.
 */
function runnableFiles(files) {
  const runnable = files.filter((p) => RUNNABLE_TEST.test(p));
  return runnable.length ? runnable : files;
}
/** Added or changed files under a test glob (REQ-GATE-3): the new tests and the fixtures and helpers they read. */
const testGlobFiles = ({ changed, config }) =>
  changed.filter((f) => f.status !== 'D' && matchesAny(f.path, config.testGlobs)).map((f) => f.path);
/**
 * The red-proof file set (REQ-GATE-64): the runnable test files among the test-glob files, so a fixture the suite output
 * never names cannot force the whole suite on base (REQ-GATE-65). When none has a runnable name (cargo's `tests/*.rs`, a
 * runner given a directory), every test-glob file stays, as before.
 */
export function proofFiles(ctx) {
  return runnableFiles(testGlobFiles(ctx));
}

/**
 * What the head test step runs (REQ-GATE-105) and the `scope` its result carries (REQ-GATE-106). In affected scope it
 * is `testFilesCommand` with the scope's runnable files (REQ-GATE-64), or null (no command) when there are none; in
 * full or runner scope it is `testCommand`. `scope` is null when the gate has no scope (it failed before REQ-GATE-103).
 */
function headTestRun({ config, scope }) {
  if (scope?.mode !== 'affected') return { command: config.testCommand, scope: scope ? { ...scope } : null };
  const files = scope.files.filter((p) => RUNNABLE_TEST.test(p));
  return { command: files.length ? filesCommand(config, files) : null, scope: { mode: 'affected', files } };
}

// A `node … --test` run in a command or script text (REQ-GATE-107).
const NODE_TEST_RUN = /(?:^|[\s;&|(])node\s(?:[^;&|\n]*\s)?--test(?=\s|$)/m;

/**
 * Whether head runs proof file `path` under `testCommand` (REQ-GATE-33, REQ-GATE-107): a `node --test` glob of it or
 * of the package.json scripts it runs matches the file, or the suite output names it. In affected scope that output is
 * the scoped run's, which names every file it was given, so it counts only when the walk finds no `node --test`: a
 * runner such as vitest applies its `include` to named files (REQ-GATE-78), and node runs any file it is given.
 */
function runByTestCommand(ctx, pkgText, out, dir) {
  const { config, scope } = ctx;
  const globs = commandTestGlobs(pkgText, [config.testCommand]);
  const texts = scriptWalk(pkgText === null ? {} : (JSON.parse(pkgText).scripts ?? {}), [config.testCommand]).texts;
  const named = scope?.mode !== 'affected' || !texts.some((t) => NODE_TEST_RUN.test(t));
  return (path) => matchesAny(path, globs) || (named && namesPath(out, path, dir));
}

/** The longest KEEL_CHANGED_PATHS value, in bytes (REQ-GATE-99): far below the OS limit on one variable or all of them. */
const CHANGED_PATHS_MAX = 65536;

/**
 * What a gate's test runs get of the changed paths (REQ-GATE-98, REQ-GATE-99): `env`, `{ KEEL_CHANGED_PATHS }` or
 * nothing, and `receipt`, the fields the test result carries. `scope` is `testScope(ctx)`, null when the gate failed
 * before it; `changed` is `changedFiles(from, head)`, git's `--no-renames` diff from the merge base (REQ-GATE-40), so a
 * rename gives both sides and no path comes from the card.
 */
function changedPathsEnv(scope, changed) {
  const unset = (reason) => ({ env: {}, receipt: { changedPaths: 'unset', changedPathsReason: reason } });
  if (!scope) return { env: {}, receipt: {} };
  // Report an unsafe list even when another trigger already requires the full suite.
  const paths = changed.map((f) => f.path);
  if (paths.some((p) => p.includes('\n'))) return unset('newline-in-path');
  const bytes = paths.reduce((n, path) => n + Buffer.byteLength(path), paths.length - 1);
  if (bytes > CHANGED_PATHS_MAX) return unset('too-large');
  if (scope.mode === 'full') return unset('full');
  const value = paths.sort().join('\n');
  return { env: { [CHANGED_PATHS]: value }, receipt: { changedPaths: paths.length } };
}

/** The suspended time in a failed run that makes it no evidence (REQ-GATE-122). */
const SLEPT_MS = 60000;
/** A suspended time for a person: seconds under 2 min, else minutes (REQ-GATE-122). */
export const sleptTime = (ms) => (ms < 120000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`);

/**
 * Run a configured command for stage `name` (REQ-GATE-122). A run that fails with SLEPT_MS or more suspended in it (the
 * watchdogs' count, `ctx.suspended`) is no evidence: tests' own wall-clock limits ran out while the lid was shut. It is
 * logged and run once more, and only the second result counts, with `suspendedMs` (both runs' suspended time). When the
 * second run fails with SLEPT_MS or more suspended too, the result has `hostSlept`, which no stage reads as a test result.
 * `suite` marks a run of `testCommand` or `testFilesCommand`: only it gets KEEL_CHANGED_PATHS (REQ-GATE-98, REQ-GATE-108).
 * `keel nightly` runs its suite through it too (REQ-SUITE-4), with a ctx of `config`, `log`, and `suspended` only.
 * A failed run while the file at `ctx.nodePath` (this process's node, `process.execPath` by default) no longer exists
 * has `nodeReplaced`, that path, and is not run again (REQ-GATE-123): no stage reads it as a test result.
 */
export function runChecked(ctx, name, command, dir, extraEnv = {}, { suite = false, ...opts } = {}) {
  const env = suite ? { ...extraEnv, ...ctx.changedPaths?.env } : extraEnv;
  const nodePath = ctx.nodePath ?? process.execPath;
  const once = () => {
    const before = ctx.suspended();
    const r = shell(command, dir, ctx.config, env, opts);
    return { r, ms: Math.max(0, ctx.suspended() - before) };
  };
  const replaced = (r) => r.code !== 0 && !existsSync(nodePath);
  const first = once();
  if (replaced(first.r)) return { ...first.r, nodeReplaced: nodePath };
  if (first.r.code === 0 || first.ms < SLEPT_MS) return first.r;
  ctx.log(`${name}: the machine slept ${sleptTime(first.ms)} during this run; running it again`);
  const again = once();
  if (replaced(again.r)) return { ...again.r, suspendedMs: Math.round(first.ms + again.ms), nodeReplaced: nodePath };
  const suspendedMs = Math.round(first.ms + again.ms);
  if (ctx.stageSleep) ctx.stageSleep.suspendedMs += suspendedMs;
  if (again.r.code !== 0 && again.ms >= SLEPT_MS) return { ...again.r, suspendedMs, hostSlept: [first.ms, again.ms] };
  return { ...again.r, suspendedMs };
}

/** The receipt field of runs a sleep made the gate run again (REQ-GATE-122): their suspended time, or nothing. */
const sleptOf = (...runs) => {
  const ms = runs.reduce((sum, r) => sum + (r?.suspendedMs ?? 0), 0);
  return ms ? { suspendedMs: ms } : {};
};

/**
 * A stage whose run is no verdict (`noVerdict`), never a test result: rule `node-replaced` when this process's node was
 * deleted (REQ-GATE-123), else rule `host-slept`, its run and rerun both failed with the machine asleep (REQ-GATE-122).
 */
const noVerdictFail = (name, r) => ({
  ...(r.nodeReplaced
    ? fail(name, 'node-replaced', {
        detail: `node ${r.nodeReplaced} no longer exists (replaced, as by a Homebrew upgrade, while the gate ran), so ${name} could not run its commands: no test result (REQ-GATE-123); gate again`,
      })
    : fail(name, 'host-slept', {
        detail: `the machine slept ${r.hostSlept.map(sleptTime).join(', then ')} during two runs of ${name}, and both failed: no test result (REQ-GATE-122); gate again with the machine awake`,
      })),
  ...sleptOf(r),
});

/**
 * Run a head command; on failure run it once more on the same checkout (REQ-GATE-18). A pass on the retry is
 * reported as flaky with the first failure kept, so a load-induced timeout neither escalates the model nor hides.
 * Each run is a `runChecked` one for stage `name` (REQ-GATE-122); a host-slept result gets no REQ-GATE-18 retry.
 */
function runHead(command, dir, ctx, { name, load: withLoad = false, ...opts }) {
  const { clock, sampleLoad } = ctx;
  const start = clock();
  const first = runChecked(ctx, name, command, dir, {}, opts);
  // The time of the first run: a flaky retry doubles the wall time but says nothing about the command's speed (REQ-GATE-45),
  // on the awake clock, so a sleep in the middle is not counted (REQ-GATE-69).
  const ms = Math.round(clock() - start);
  if (first.code === 0) return { code: 0, out: first.out, ms, ...sleptOf(first) };
  if (noVerdict(first)) return { ...first, ms };
  // The machine's load when the first run ended, before the retry adds its own (REQ-GATE-109): a test step only.
  const load = withLoad ? { load: sampleLoad() } : {};
  const again = runChecked(ctx, name, command, dir, {}, opts);
  if (noVerdict(again)) return { ...again, ms, ...sleptOf(first, again) };
  if (again.code === 0) return { code: 0, out: first.out, flaky: true, ms, ...load, ...sleptOf(first, again) };
  // The first failure is the one reported, its timeout included: a retry can fail only because of what the first run
  // left, as a port a dev server still held did (BUI-2389). The retry's failure follows as a second note.
  return { ...first, ms, ...load, retry: again, ...sleptOf(first, again) };
}

/**
 * The load reading of a failed or flaky test step (REQ-GATE-109): the gate slots held (`slotsInUse`, 0 without a slot
 * dir) and the CPU idle share over a 1 s sample, rounded to 3 places.
 */
const machineLoad = (slotDir) => () => ({ gates: slotDir ? slotsInUse(slotDir) : 0, idle: Math.round(cpuIdleShare() * 1000) / 1000 });

/** How a failed run ended, for the retry note (REQ-GATE-18). */
const ended = (r) => (r.timedOut ? 'stopped at its limit' : r.signal ? `stopped by ${r.signal}` : `exit ${r.code}`);
/**
 * The retry's failure as a second note beside the first run's (REQ-GATE-18): how it ended and its tail, in the stage's
 * `retry` field, so `output` stays the first run's tail. Nothing when the retry did not run or passed.
 */
const retryNote = (r) =>
  r.retry ? { retry: `keel: the retry (REQ-GATE-18) failed too (${ended(r.retry)}):\n${tail(r.retry.out, 1000)}` } : {};

const headResult = (name, r, rule, { limitSec = COMMAND_TIMEOUT_SEC, isTest = false } = {}) => ({
  ...(r.code === 0
    ? { name, pass: true, problems: [] }
    : noVerdict(r)
      ? noVerdictFail(name, r)
      : r.timedOut
        ? fail(name, 'command-timeout', { detail: timeoutDetail(name, limitSec, isTest) })
        : rule
          ? fail(name, rule)
          : { name, pass: false, problems: [] }),
  ...(typeof r.ms === 'number' ? { ms: r.ms } : {}),
  ...sleptOf(r), // REQ-GATE-122
  ...(r.flaky ? { flaky: true } : {}),
  ...(r.code !== 0 || r.flaky ? { output: tail(r.out) } : {}),
  ...retryNote(r),
});

/** Why a stage stopped at its limit (REQ-GATE-75): the limit and the keel.json key that sets it, never a bare failure. */
export const timeoutDetail = (name, limitSec, isTest) =>
  `${name} ran past its ${limitSec} s limit of awake time and was stopped (REQ-GATE-67): not a test failure` +
  (isTest ? '; a suite that needs longer sets testTimeoutSec in keel.json (REQ-GATE-75)' : '');

// A line that names a failed test (REQ-GATE-73): the card's marks plus the runners' marks failingTests reads (REQ-RUN-46).
const FAILURE_LINE = /^(?:[✘✖]|not ok\b|FAILED\b|FAIL )/u;
const AFTER_FAILURE = 15; // lines kept after each failure line: the error and its location (REQ-GATE-73)
const EXCERPT_MAX = 20000; // characters of failure excerpts; the full output is in the saved log (REQ-GATE-74)

/**
 * Each line naming a failed test with the 15 lines after it (REQ-GATE-73), overlapping excerpts merged and gaps shown
 * as `--`, so a failure that the suite printed long before its last lines is not lost. Empty when no line names one.
 */
export function failureExcerpts(out) {
  const lines = out.split('\n');
  const keep = new Set();
  lines.forEach((raw, i) => {
    const line = raw.replace(ANSI, '').trim();
    if (!FAILURE_LINE.test(line) && !FAILED_TEST.some((re) => re.test(line))) return;
    for (let j = i; j <= Math.min(i + AFTER_FAILURE, lines.length - 1); j += 1) keep.add(j);
  });
  const parts = [];
  let last = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (last >= 0 && i > last + 1) parts.push('--');
    parts.push(lines[i]);
    last = i;
  }
  const text = parts.join('\n');
  return text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX)}\n… more failures cut; see the full test output` : text;
}

/**
 * Where a failed test step's full output is saved (REQ-GATE-74): `gates/` beside the receipts (the state dir, as
 * `keel gate` and `keel run` set it), one directory per repository and one file per head; none without a receipt dir.
 */
function testLogFile(repo, head, receiptDir) {
  if (!receiptDir) return null;
  // Keyed by the repository (git common dir), so every worktree of one repo writes to one directory.
  const repository = realpathSync(resolve(repo, git(['rev-parse', '--git-common-dir'], repo).trim()));
  const key = `${basename(dirname(repository))}-${createHash('sha256').update(repository).digest('hex').slice(0, 8)}`;
  return join(dirname(receiptDir), 'gates', key, `${head}-test.log`);
}

/**
 * The result of the test command's step (REQ-GATE-73, -74). On failure the output is the failing tests' excerpts,
 * then the tail as before, then the path of the saved full output, so a failure followed by many lines is not lost.
 */
function testStepResult(name, r, { repo, head, receiptDir, config, changedPaths }, rule, scope = null) {
  const result = {
    ...headResult(name, r, rule, { limitSec: commandLimitSec(config.testCommand, config), isTest: true }),
    ...(r.load ? { load: r.load } : {}), // REQ-GATE-109
    ...changedPaths?.receipt, // REQ-GATE-99
    ...(scope ? { scope } : {}), // REQ-GATE-106
  };
  if (r.code === 0) return result;
  const excerpts = failureExcerpts(r.out);
  const path = testLogFile(repo, head, receiptDir);
  let saved = null;
  if (path) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, r.out);
      saved = `keel: full test output: ${path}`;
    } catch (err) {
      // REQ-GATE-74: a log that cannot be written is reported, never fatal: the test step's own failure is the result.
      saved = `keel: full test output not saved: ${err.message}`;
    }
  }
  const parts = [...(excerpts ? ['keel: failing tests:', excerpts, 'keel: last output:'] : []), result.output, ...(saved ? [saved] : [])];
  return { ...result, output: parts.join('\n'), ...(saved?.startsWith('keel: full test output: ') ? { log: path } : {}) };
}

/** The words for a stage that passed on the REQ-GATE-80 extra full run; `keel run` shows the same (REQ-RUN-93). */
export const loadFlakyNote = (r) =>
  `load-flaky-retried: ${r.flakyRetry.files.join(', ')} failed in the full run, passed alone and on one more full run`;

/** The test scope a head test step ran, for its stage line (REQ-GATE-106). */
const scopeNote = (s) =>
  s.mode === 'affected'
    ? `scope: affected, ${s.files.length} files`
    : s.mode === 'runner'
      ? `scope: runner, ${s.paths} paths`
      : `scope: full: ${s.trigger}${s.path === undefined ? '' : ` ${s.path}`}`;

/** One `keel gate` output line per stage. */
export const stageLine = (r) =>
  `${r.pass ? 'PASS' : 'FAIL'} ${r.name}${r.note ? ` (note: ${r.note.rule}: ${r.note.detail})` : ''}${r.flaky ? ' (flaky: failed once, passed on retry)' : ''}${r.flakyRetry ? ` (${loadFlakyNote(r)})` : ''}${r.quarantined ? ` (${quarantineNote(r)})` : ''}${r.baseRedFixed ? ` (base-red-fixed: ${r.baseRedFixed.join(', ')})` : ''}${r.fallback ? ` (fallback reviewer ${r.reviewer}; ${r.fallback.from} ${r.fallback.status})` : ''}${r.effort ? ` (re-review of a small doc change: effort ${r.effort})` : ''}${r.unavailable?.length ? ` (out: ${r.unavailable.map(outLine).join('; ')})` : ''}${r.unparsed?.length ? ` (unparsed: ${r.unparsed.join('; ')})` : ''}${r.scope ? ` (${scopeNote(r.scope)})` : ''}${r.problems.length ? ` ${JSON.stringify(r.problems)}` : ''}`;

/** Checks and the regression tests run on a fresh checkout of head, never on worker leftovers (REQ-GATE-1, -3, -13, -14). */
function candidateStages(ctx) {
  const { card, config } = ctx;
  // Names come from the card, commands only from base keel.json (REQ-GATE-15): card text never reaches a shell.
  const unknown = card.acceptance.filter((name) => !Object.hasOwn(config.acceptance, name));
  if (unknown.length) return [fail('acceptance', 'unknown-acceptance', { names: unknown })];
  const failed = { test: null }; // the head test step that failed as a real test failure, to classify on base (REQ-GATE-77)
  const results = ctx.onHead((dir, { installed, ms }) => {
    if (installed) return [installFailed('install', installed)];
    return headSteps(ctx, dir, config.install ? [{ name: 'install', pass: true, problems: [], ms }] : [], failed);
  });
  // Outside the head callback, so the two shared checkouts are never held together.
  const test = failed.test;
  if (!test) return results;
  const stageSleep = { suspendedMs: test.suspendedMs ?? 0 };
  const diagnosis = { ...ctx, stageSleep };
  const rule = testFailureClass(diagnosis, test.files);
  if (stageSleep.suspendedMs) Object.assign(test, stageSleep);
  if (noVerdict(rule)) {
    Object.assign(test, noVerdictFail(test.name, rule), stageSleep);
    return results;
  }
  if (rule) test.problems = [...test.problems, { rule, files: test.files }];
  return rule === 'test-load-flaky' ? retryLoadFlaky(ctx, results, test) : results;
}

/**
 * The head stages, pushed to `results`: the configured checks, the regression run, the targeted-on-head row, the card's
 * acceptance commands, and the integrity check. With `resume`, they start after the step named `resume.after`, whose
 * passing output is `resume.out` (REQ-GATE-80). A test step that fails as a real test failure is kept in `failed.test`,
 * so the caller can classify it on base (REQ-GATE-77).
 */
function headSteps(ctx, dir, results, failed, resume = null) {
  const { head, card, config } = ctx;
  const failing = (out) => failingTestFiles(out, testFilesAt(ctx, head), dir);
  const headTest = headTestRun(ctx); // REQ-GATE-105
  /** An affected head test step with no runnable file: no command runs, and it passes (REQ-GATE-105). */
  const notRun = (name) => ({ name, pass: true, problems: [], ran: false, ...ctx.changedPaths?.receipt, scope: headTest.scope });
  /**
   * The test step's result; on failure it names the test files the output shows failing (REQ-GATE-77), and on a pass
   * only on the retry, the files its first run showed failing (REQ-RUN-102).
   */
  const testStep = (name, r, rule) => {
    const result = testStepResult(name, r, ctx, rule, headTest.scope);
    if (r.code === 0) return r.flaky ? { ...result, ...flakyNamed(failing(r.out), r.out) } : result;
    const files = failing(r.out);
    const held = quarantined(ctx, r, files, failing);
    if (held) return { ...result, pass: true, problems: [], quarantined: held };
    // A same-head re-gate needs the full 40 lines even when the receipt's output is clipped to 2000 characters.
    const step = { ...result, files, ...(files.length ? { flakyTail: lastLines(r.out, 40) } : {}) };
    if (!inconclusive(r)) failed.test = step;
    return step;
  };
  let suiteOut = resume?.out ?? ''; // what the whole suite printed on head (REQ-GATE-33)
  // A resumed run skips every step up to the one it retried: a check, or regression-on-head, which follows every check.
  let skip = Boolean(resume);
  for (const [name, command] of Object.entries(config.checks)) {
    if (skip) {
      skip = name !== resume.after;
      continue;
    }
    const isTest = command === config.testCommand;
    if (isTest && headTest.command === null) {
      results.push(notRun(name));
      continue;
    }
    const r = runHead(isTest ? headTest.command : command, dir, ctx, { name, load: isTest, suite: isTest, test: isTest });
    if (isTest) suiteOut = r.out;
    results.push(isTest ? testStep(name, r) : headResult(name, r));
    if (!results.at(-1).pass) break; // a quarantined test step passes, so the checks after it run (REQ-GATE-115)
  }
  const testedByChecks = Object.values(config.checks).includes(config.testCommand);
  if (!skip && results.every((r) => r.pass) && needsProof(card) && !testedByChecks) {
    if (headTest.command === null) results.push(notRun('regression-on-head'));
    else {
      const r = runHead(headTest.command, dir, ctx, { name: 'regression-on-head', load: true, suite: true, test: true });
      suiteOut = r.out;
      results.push(testStep('regression-on-head', r, 'regression-fails-on-head'));
    }
  }
  // The red proof runs only the new files on base (REQ-GATE-33) when two things hold on head: testCommand (and CI)
  // really runs each new file, because the whole suite's output names it or a `node --test` glob of testCommand or the
  // package.json scripts it runs matches it; and the files command passes, on its first run or on one more after a
  // real test failure (REQ-GATE-121), so a runner that cannot take these files fails here, not as a false "fails on
  // base". Otherwise the red proof runs the whole suite. In affected scope the head output is the scoped run's, so it
  // counts only for a runner other than `node --test` (REQ-GATE-107).
  if (results.every((r) => r.pass) && needsProof(card) && config.testFilesCommand) {
    const proof = proofFiles(ctx);
    const pkg = join(dir, 'package.json');
    const ranBySuite = runByTestCommand(ctx, existsSync(pkg) ? readFileSync(pkg, 'utf8') : null, suiteOut, dir);
    const unseen = proof.filter((p) => !ranBySuite(p));
    const run = () => runChecked(ctx, 'targeted-on-head', filesCommand(config, proof), dir, {}, { test: true, suite: true });
    const first = proof.length && !unseen.length ? run() : null;
    // REQ-GATE-121: a real test failure gets one more run on head. A runner that cannot take the files fails twice; a
    // load flake does not. A timeout or exit 126/127 is no test failure, so it gets no second run.
    const again = first && first.code !== 0 && !inconclusive(first) ? run() : null;
    const r = again ?? first;
    if (noVerdict(r)) {
      results.push({ ...noVerdictFail('targeted-on-head', r), ...sleptOf(first, again) });
      return results;
    }
    // REQ-GATE-78: a runner that names the files it runs, but not every proof file, filtered some out (vitest's include).
    const named = r?.code === 0 ? proof.filter((p) => namesPath(r.out, p, dir)) : [];
    const skipped = named.length ? proof.filter((p) => !named.includes(p)) : [];
    ctx.targeted = r?.code === 0 && !skipped.length;
    // A targeted red proof after a second run on head must fail two times in a row on base (REQ-GATE-121).
    ctx.targetedFlaky = ctx.targeted && Boolean(again);
    results.push({
      name: 'targeted-on-head',
      pass: true,
      problems: [],
      targeted: ctx.targeted,
      ...(ctx.targetedFlaky ? { flaky: true } : {}),
      ...(unseen.length ? { unseen } : {}),
      ...(skipped.length ? { skipped } : {}),
      ...(first?.code ? { output: tail(first.out) } : {}),
      ...sleptOf(first, again), // REQ-GATE-122
    });
  }
  for (const name of results.every((r) => r.pass) ? card.acceptance : []) {
    const r = runHead(config.acceptance[name], dir, ctx, { name: `acceptance:${name}` });
    results.push(headResult(`acceptance:${name}`, r));
    if (r.code !== 0) break;
  }
  if (revParse('HEAD', dir) !== head || trackedContentDirty(dir)) results.push(fail('integrity', 'candidate-mutated-by-checks'));
  return results;
}

/**
 * A head test step that failed only in the full run (`test-load-flaky`, REQ-GATE-77) gets one more `testCommand` run
 * on head (REQ-GATE-80), never more, and only this class (REQ-GATE-81). When it exits 0, the step passes with
 * `flakyRetry` naming the files that failed under load, keeps the first run's output, and the head stages after it run.
 * Otherwise the results stay as they were. A gate that failed another head step too (integrity) gets no retry.
 */
function retryLoadFlaky(ctx, results, test) {
  const { config } = ctx;
  if (results.some((r) => !r.pass && r !== test)) return results;
  const before = results.slice(0, results.indexOf(test));
  // The same command the test step ran: the scoped one in affected scope (REQ-GATE-105). A step that ran no command
  // passed, so it is never the failed `test`.
  const headTest = headTestRun(ctx);
  const retried = ctx.onHead((dir, { installed }) => {
    if (installed) return null;
    // `onHead` resets its shared checkout before every use (REQ-GATE-58). Re-run the checks before the test so build
    // output they made exists for the extra full run and for the later checks that resume in this same checkout.
    for (const [name, command] of Object.entries(config.checks)) {
      if (name === test.name) break;
      const isTest = command === config.testCommand;
      if (isTest && headTest.command === null) continue;
      const check = runHead(isTest ? headTest.command : command, dir, ctx, { name, suite: isTest, test: isTest });
      const row = before.find((step) => step.name === name);
      if (noVerdict(check)) return [...before.slice(0, before.indexOf(row)), noVerdictFail(name, check)];
      if (check.suspendedMs) Object.assign(row, sleptOf(row, check));
      if (check.code !== 0) return null;
    }
    const r = runChecked(ctx, test.name, headTest.command, dir, {}, { suite: true, test: true });
    Object.assign(test, sleptOf(test, r));
    if (noVerdict(r)) return [...before, { ...noVerdictFail(test.name, r), ...sleptOf(test) }];
    if (r.code !== 0) return null;
    const { files, ...step } = test;
    const passed = { ...step, pass: true, problems: [], flakyRetry: { files } };
    // A test step that fails after the resume is not classified again: one retry per gate (REQ-GATE-81).
    return headSteps(ctx, dir, [...before, passed], { test: null }, { after: test.name, out: r.out });
  });
  return retried ?? results;
}

/** The UTC day of `now()`, `YYYY-MM-DD`, that a quarantine entry's `until` is read against (REQ-GATE-115). */
export const utcDay = (date) => date.toISOString().slice(0, 10);

/**
 * The quarantine entries that let a failed head test step pass (REQ-GATE-115), or null. Only a real test failure on the
 * first run and on the REQ-GATE-18 retry counts, never a timeout or a missing command; the test files both runs' output
 * shows failing (the REQ-GATE-77 rule) must not be empty, and each must have an entry of base keel.json whose `until`
 * is today or later. One file outside the list, or one past its day, and the step fails as before.
 */
function quarantined({ config, now }, r, files, failing) {
  if (!config.quarantine?.length || !r.retry || inconclusive(r) || inconclusive(r.retry)) return null;
  const named = [...new Set([...files, ...failing(r.retry.out)])];
  if (!named.length) return null;
  const today = utcDay(now());
  const entries = named.map((file) => config.quarantine.find((e) => e.file === file && e.until >= today));
  return entries.every(Boolean) ? entries.map(({ file, card, until }) => ({ file, card, until })) : null;
}
const quarantineNote = (r) => `quarantined: ${r.quarantined.map((e) => `${e.file} ${e.card} until ${e.until}`).join(', ')}`;

/** The last `n` lines of `s`, its trailing white space left out. */
export const lastLines = (s, n) => s.trimEnd().split('\n').slice(-n).join('\n');

/**
 * What a test step that passed only on the REQ-GATE-18 retry records of its first run (REQ-RUN-102): `flakyFiles`, the
 * test files that run's output shows failing (the REQ-GATE-77 rule), and `flakyTail`, its last 40 lines. Nothing when no
 * file is named, so such a receipt keeps the shape it had.
 */
const flakyNamed = (files, out) => (files.length ? { flakyFiles: files, flakyTail: lastLines(out, 40) } : {});

/** The test files (`testGlobs`) at `ref`. */
export const testFilesAt = ({ repo, config }, ref) =>
  git(['ls-tree', '-r', '-z', '--name-only', ref], repo)
    .split('\0')
    .filter((p) => p && matchesAny(p, config.testGlobs));

/**
 * Whether a head test failure is one the card did not cause (REQ-GATE-77): every failing file is outside the card's
 * changed files, and run alone with `testFilesCommand` they fail on base too (`test-red-on-base`), or pass on base and on
 * head (`test-load-flaky`). Null otherwise: a file fails alone on head, a run is inconclusive, or nothing names a file.
 */
function testFailureClass(ctx, files) {
  const { config, changed } = ctx;
  const own = new Set(changed.map((f) => f.path));
  if (!config.testFilesCommand || !files.length || files.some((p) => own.has(p))) return null;
  const command = filesCommand(config, runnableFiles(files));
  // A red base gets the REQ-GATE-18 retry, so a load-induced failure on base is not read as red.
  const onBase = ctx.onBase((dir, { installed }) =>
    installed ? null : runHead(command, dir, ctx, { name: 'failing test files on base', test: true, suite: true }),
  );
  if (noVerdict(onBase)) return onBase;
  if (!onBase || inconclusive(onBase)) return null;
  if (onBase.code !== 0) return 'test-red-on-base';
  // No retry on head: a file that fails alone there may be the change's, so only a first-run pass clears it. A run the
  // machine slept through is no first run, so it is run again (REQ-GATE-122).
  const onHead = ctx.onHead((dir, { installed }) =>
    installed ? null : runChecked(ctx, 'failing test files on head', command, dir, {}, { test: true, suite: true }),
  );
  if (noVerdict(onHead)) return onHead;
  return onHead?.code === 0 ? 'test-load-flaky' : null;
}

/**
 * Where the green baseline of this base is cached (REQ-GATE-17): one file per repository, base commit, test command,
 * install command, linked dirs, and UTC day, so a stale toolchain cannot keep a base green for longer than a day, and
 * the KEEL_CHANGED_PATHS value when set (REQ-GATE-100): a runner that scopes by it ran only this change's tests on base.
 */
function baseGreenFile({ repo, base, config, cacheDir, changedPaths }) {
  if (!cacheDir) return null;
  const day = new Date().toISOString().slice(0, 10);
  // Keyed by the repository (git common dir), not the worktree: every card's worktree shares one green base.
  const repository = realpathSync(resolve(repo, git(['rev-parse', '--git-common-dir'], repo).trim()));
  const scoped = changedPaths?.env?.[CHANGED_PATHS];
  const key = [
    repository,
    base,
    config.testCommand,
    config.install ?? '',
    linkedDirs(config).join(','),
    day,
    // An unset value adds nothing, so its key is the one an unscoped base always had; a set one adds a part.
    ...(scoped === undefined ? [] : [scoped]),
  ].join('\0');
  return join(cacheDir, 'base-green', createHash('sha256').update(key).digest('hex'));
}

// A failure word or mark, or a `path:<line>` location (a stack frame, a pytest or go error line), on a line naming a file.
const FAILURE_MARK = /\b(?:FAIL(?:ED)?|failed|Error|not ok)\b|[✗✕×✖]/;
// The first line of a runner console block (REQ-GATE-101): vitest prints a test's console output as
// `stdout | <file> > <test>` or `stderr | <file> > <test>`, then the output, up to a blank line.
const CONSOLE_BLOCK = /^(?:stdout|stderr) \| \S/;
// A failure mark that outweighs a whole-file pass line (REQ-GATE-102).
const FILE_FAIL_MARK = /\bFAIL\b|×/;
/**
 * The test files of `files` that runner output `out` shows failing in checkout `dir` (REQ-GATE-77, REQ-SUITE-1): the one
 * rule that names a head test failure, shared by the gate's test step and `keel nightly`.
 */
export const failingTestFiles = (out, files, dir) => files.filter((p) => failsIn(out, p, dir));

/**
 * Whether runner output shows `path` failing (REQ-GATE-52): a line names it with a failure mark or a location. A line
 * that only names it (a runner listing each file it runs, `✓ test/x.test.js`) does not count, nor a mark in the path itself,
 * nor a line in a console block, the output a passing test logs (REQ-GATE-101). A file marked as passed as a whole
 * (`✓ <path> (<n> tests)`) that no `FAIL` or `×` line names does not fail (REQ-GATE-102), though a stack frame names it.
 */
function failsIn(out, path, dir) {
  const passLine = new RegExp(`^✓ +(?:${escapeRe(`${dir}/`)}|${escapeRe(`${realpathSync(dir)}/`)})?${escapeRe(path)} \\(\\d+ tests?\\b`);
  const location = new RegExp(`${escapeRe(path)}:\\d`);
  let block = false;
  let failed = false;
  let passed = false;
  let marked = false;
  for (const line of out.split('\n')) {
    const plain = line.replace(ANSI, '').trim();
    if (!plain) block = false;
    else if (CONSOLE_BLOCK.test(plain)) block = true;
    if (block || !plain.includes(path)) continue;
    passed ||= passLine.test(plain);
    marked ||= namesPath(plain, path, dir) && FILE_FAIL_MARK.test(plain.replaceAll(path, ''));
    failed ||= line.includes(path) && namesPath(line, path, dir) && (FAILURE_MARK.test(line.replaceAll(path, '')) || location.test(line));
  }
  return failed && (!passed || marked);
}

/**
 * A red base baseline (REQ-GATE-52). It passes the red proof as `base-red-fixed` only when every failing file is a proof
 * file the card modifies: those are red on base and pass on head. A targeted baseline ran only such files; an untargeted
 * one must pass with them removed from the base checkout. Never recorded (REQ-GATE-17). Otherwise `baseline-not-green`
 * names the base test files the runner output shows failing.
 */
function baseRed(ctx, dir, proof, onBase, baseline) {
  const { repo, base, config } = ctx;
  const baseTests = () => testFilesAt(ctx, base);
  const modified = onBase ?? proof.filter((p) => fileMode(base, p, repo));
  const outs = [baseline.out];
  const named = (files) => files.filter((p) => outs.some((out) => failsIn(out, p, dir)));
  const output = tail(baseline.out);
  // A timeout or a runner that cannot start is not a test failure; a targeted failure must name a file it ran.
  let fixed = !inconclusive(baseline) && (onBase ? named(onBase).length > 0 : false);
  // A targeted run names a proof file, but a test file the card does not modify may fail in it too (REQ-GATE-52). Only
  // runnable test files count (REQ-GATE-64): a helper the fixed test calls shows up in its stack frames, failing or not.
  // With no runnable name on base (cargo's tests/*.rs), a test cannot be told from a helper, so the run alone decides.
  const others = () => baseTests().filter((p) => RUNNABLE_TEST.test(p) && !modified.includes(p));
  if (fixed && onBase && named(others()).length) fixed = false;
  let flaky = false;
  if (!onBase && modified.length && !inconclusive(baseline)) {
    for (const p of modified) {
      const err = writeInside(dir, p, (t) => unlinkSync(t));
      if (err) return fail('red-proof', 'unsafe-path', { detail: err });
    }
    const without = runHead(config.testCommand, dir, ctx, { name: 'red-proof', suite: true });
    if (noVerdict(without)) return noVerdictFail('red-proof', without); // REQ-GATE-122: no test result, so no baseline verdict
    fixed = without.code === 0;
    flaky = Boolean(without.flaky);
    if (!fixed) outs.push(without.out);
  }
  if (fixed) {
    const files = named(modified);
    // The modified files are red on base by themselves; a new proof file has no base version, so it is shown to fail on
    // base here, overlaid alone (REQ-GATE-52, REQ-GATE-3).
    const fresh = proof.filter((p) => !modified.includes(p));
    if (fresh.length) {
      const overlaid = overlayProof(
        ctx,
        dir,
        testGlobFiles(ctx).filter((p) => !modified.includes(p)),
        fresh,
      );
      if (!overlaid.pass) return overlaid;
    }
    return {
      name: 'red-proof',
      pass: true,
      problems: [],
      files: proof,
      baseRedFixed: files.length ? files : modified,
      output,
      ...(flaky ? { flaky: true } : {}),
      ...(onBase ? { targeted: true } : {}),
    };
  }
  const files = named(baseTests());
  return { ...fail('red-proof', 'baseline-not-green', files.length ? { files } : {}), output, ...retryNote(baseline) };
}

/**
 * Put `writes` (head versions) on the base checkout and run the proof files there (REQ-GATE-3): the run must fail with a
 * real test failure that names one of them. The fixtures and helpers the new tests read go on base with them
 * (REQ-GATE-64); only the proof files run when the overlay is targeted.
 */
function overlayProof(ctx, dir, writes, proof) {
  const { repo, head } = ctx;
  for (const p of writes) {
    const err = writeInside(dir, p, (t) => {
      const blob = showBlob(head, p, repo);
      writeFileSync(t, blob.data);
      chmodSync(t, blob.mode === '100755' ? 0o755 : 0o644);
    });
    if (err) return fail('red-proof', 'unsafe-path', { detail: err });
  }
  // After a second files run on head (REQ-GATE-121), the overlay must fail two times in a row, so a flake is not read as red.
  const runs = ctx.targetedFlaky ? 2 : 1;
  let result = null;
  for (let i = 0; i < runs && !result?.problems.length; i++) result = overlayRun(ctx, dir, proof, i > 0);
  return result;
}

/**
 * One overlay run of the proof files on base (REQ-GATE-3); `again` marks the second run of REQ-GATE-121. A run the
 * machine slept through is run again, and its row names the sleep (REQ-GATE-122).
 */
function overlayRun(ctx, dir, proof, again) {
  const { config } = ctx;
  const command = ctx.targeted ? filesCommand(config, proof) : config.testCommand;
  const r = runChecked(ctx, 'red-proof', command, dir, {}, { test: true, suite: true });
  return { ...overlayResult(ctx, r, proof, again), ...sleptOf(r) };
}

/** The red-proof row of one overlay run `r` (REQ-GATE-3). */
function overlayResult(ctx, r, proof, again) {
  const { config } = ctx;
  const output = tail(r.out);
  const flaky = again ? { flaky: true } : {};
  if (noVerdict(r)) return { ...noVerdictFail('red-proof', r), output }; // REQ-GATE-122: neither red nor green
  if (inconclusive(r)) return { ...fail('red-proof', 'inconclusive', { code: r.code, ...flaky }), output };
  if (r.code === 0) {
    // A runner that lists its test files by name never runs a new file; say so instead of "passes on base" alone. A
    // targeted run was given the files by name, so they ran.
    const unseen = !ctx.targeted && proof.every((p) => !r.out.includes(basename(p)));
    const hint = unseen ? { hint: 'no new test file appears in the test output: the test command may not run them' } : {};
    // A diff of only test files carries its fix onto base with the tests, so no test of it can fail there (REQ-GATE-3):
    // the card's kind is wrong, which no stronger model can fix (machine-setup PR #261, 2026-12-21). Prose is not
    // overlaid, yet the tests passed on base without it, so no test reads the prose change: a diff of test files and
    // prose is test-only too (BUI-2826, BUI-2595). Any other file counts as code.
    const testOnly = (ctx.changed ?? []).every((f) => matchesAny(f.path, config.testGlobs) || PROSE.has(extname(f.path)));
    const detail = { files: proof, ...hint, ...(testOnly ? { testOnly: true } : {}), ...flaky };
    return { ...fail('red-proof', 'test-passes-on-base', detail), output };
  }
  if (!proof.some((p) => r.out.includes(basename(p))))
    return { ...fail('red-proof', 'failure-not-in-new-tests', { files: proof, ...flaky }), output };
  return { name: 'red-proof', pass: true, problems: [], files: proof, output, ...(ctx.targeted ? { targeted: true } : {}) };
}

/**
 * Counterfactual regression proof (REQ-GATE-3): the base must be green, and the new tests overlaid on base
 * must fail as a real test failure that names a new test file.
 */
function redProof(ctx) {
  const { repo, base, card, config } = ctx;
  if (!needsProof(card)) return null;
  const proof = proofFiles(ctx);
  if (!proof.length) return fail('red-proof', 'no-test-changed');
  // In the gate's shared base checkout, which test-edit proof gets back reset to base (REQ-GATE-61, -62).
  return ctx.onBase((dir, { installed }) => {
    if (installed) return installFailed('red-proof', installed);
    const cached = baseGreenFile(ctx);
    let flaky = false;
    // A targeted overlay runs only the proof files, so only their base versions need a green baseline; a new file has
    // none (REQ-GATE-17). An untargeted overlay runs the whole suite, so the whole suite must be green on base.
    const onBase = ctx.targeted ? proof.filter((p) => fileMode(base, p, repo)) : null;
    if ((!cached || !existsSync(cached)) && onBase?.length !== 0) {
      const command = onBase ? filesCommand(config, onBase) : config.testCommand;
      const baseline = runHead(command, dir, ctx, { name: 'red-proof', test: true, suite: true }); // A load-induced base failure gets one retry too (REQ-GATE-18).
      if (noVerdict(baseline)) return noVerdictFail('red-proof', baseline); // REQ-GATE-122: not a red base
      flaky = Boolean(baseline.flaky);
      if (baseline.code !== 0) return baseRed(ctx, dir, proof, onBase, baseline);
      if (cached && !onBase) {
        mkdirSync(dirname(cached), { recursive: true });
        writeFileSync(cached, `${new Date().toISOString()}\n`); // Only a green base is cached (REQ-GATE-17).
      }
    }
    const result = overlayProof(ctx, dir, testGlobFiles(ctx), proof);
    return result.pass && flaky ? { ...result, flaky: true } : result;
  });
}

/**
 * The test files that prove an edit to the test-glob file `p` (REQ-GATE-116, REQ-GATE-114): `p` itself when it has a
 * runnable name (REQ-GATE-64) or when no head test file has one (cargo's `tests/*.rs`), else the runnable head test files
 * that import it by a relative path, or `{ why }` when none does.
 */
function editRunFiles({ repo, head, config }, p) {
  if (RUNNABLE_TEST.test(p)) return { run: [p] };
  const all = git(['ls-tree', '-r', '-z', '--name-only', head], repo).split('\0').filter(Boolean);
  const tests = new Set(all.filter((f) => RUNNABLE_TEST.test(f) && matchesAny(f, config.testGlobs)));
  if (!tests.size) return { run: [p] };
  // Only a file whose text names the helper's stem (`support`, or the dir of an `index` file) can import it.
  const stem = basename(p, extname(p)) === 'index' ? basename(dirname(p)) : basename(p, extname(p));
  const grep = exec('git', ['grep', '-l', '-z', '-F', '-e', stem, head, '--'], repo);
  if (grep.status > 1) throw new Error(`git grep failed in ${repo}: ${grep.stderr.trim()}`);
  const files = new Set(all);
  const run = grep.stdout
    .split('\0')
    .map((s) => s.slice(head.length + 1))
    .filter((t) => tests.has(t))
    .filter((t) => [...(showFile(head, t, repo) ?? '').matchAll(RELATIVE_IMPORT)].some((m) => resolveImport(t, m[2], files) === p))
    .sort();
  return run.length ? { run } : { why: `${p} is a test helper no test file imports` };
}

/**
 * Each edited existing test (REQ-GATE-44) by itself: it passes alone on head, and, overlaid alone on base (the other
 * edited files as on base), fails with a real test failure, so the edit is needed by the change, as REQ-GATE-3 proves
 * for a new test. An edited helper is run through the test files that import it (REQ-GATE-116).
 */
function testEditProof(ctx) {
  const { repo, base, head, config } = ctx;
  const files = ctx.testEdits ?? [];
  if (!files.length) return null;
  const locked = (path, why, output) => ({
    ...fail('test-edit-proof', 'existing-test-changed', { path, why }),
    ...(output ? { output: tail(output) } : {}),
  });
  const runs = new Map();
  for (const p of files) {
    const { run, why } = editRunFiles(ctx, p);
    if (why) return locked(p, why);
    runs.set(p, run);
  }
  // How a helper's run is named in a why: through the test files that import it.
  const via = (p) => (runs.get(p)[0] === p ? 'alone' : `through ${runs.get(p).join(', ')}`);
  // Each file gets its own use of the shared checkouts, which resets them first (REQ-GATE-58, -62): an untracked file or
  // other change that one file's run made must not decide another file's result.
  for (const p of files) {
    const onHead = ctx.onHead((dir, { installed }) => {
      if (installed) return installFailed('test-edit-proof', installed);
      const r = runChecked(ctx, 'test-edit-proof', filesCommand(config, runs.get(p)), dir, {}, { test: true, suite: true });
      if (noVerdict(r)) return { ...noVerdictFail('test-edit-proof', r), output: tail(r.out) }; // REQ-GATE-122
      return r.code !== 0 ? locked(p, `fails ${via(p)} on head with testFilesCommand`, r.out) : null;
    });
    if (onHead) return onHead;
  }
  const passesOnBase = []; // edited tests that pass on base: needed only if their base version fails on head
  for (const p of files) {
    // An importer the change adds has no base version to run; with none on base, the helper cannot fail there.
    const onBase = runs.get(p).filter((t) => t === p || fileMode(base, t, repo));
    if (!onBase.length) {
      passesOnBase.push({ p, out: '' });
      continue;
    }
    // The shared base checkout, reset to base before each file: none of the files overlaid before is left (REQ-GATE-61, -62).
    const baseRun = ctx.onBase((dir, { installed }) => {
      if (installed) return installFailed('test-edit-proof', installed);
      // One edited file at a time, the others as on base: an edit to one test must not be what makes another fail.
      const err = writeInside(dir, p, (t) => {
        const blob = showBlob(head, p, repo);
        writeFileSync(t, blob.data);
        chmodSync(t, blob.mode === '100755' ? 0o755 : 0o644);
      });
      if (err) return fail('test-edit-proof', 'unsafe-path', { detail: err });
      const r = runChecked(ctx, 'test-edit-proof', filesCommand(config, onBase), dir, {}, { test: true, suite: true });
      if (noVerdict(r)) return { ...noVerdictFail('test-edit-proof', r), output: tail(r.out) }; // REQ-GATE-122
      if (inconclusive(r)) return { ...fail('test-edit-proof', 'inconclusive', { path: p, code: r.code }), output: tail(r.out) };
      if (r.code === 0) passesOnBase.push({ p, out: r.out });
      return null;
    });
    if (baseRun) return baseRun;
  }
  // Outside the base callback, so the two shared checkouts are never held together.
  for (const { p, out } of passesOnBase) {
    const old = oldTestFailsOnHead(ctx, p, runs.get(p));
    if (noVerdict(old)) return { ...noVerdictFail('test-edit-proof', old), output: tail(old.out) }; // REQ-GATE-122
    if (!old) return locked(p, `passes ${via(p)} on base, so the change does not need the edit`, out);
  }
  return { name: 'test-edit-proof', pass: true, problems: [], files };
}

/**
 * The other proof that an edit is needed (REQ-GATE-44): for an edit that only adds lines, the base version of the test,
 * overlaid alone on head, fails with a real test failure when `run` runs (the test itself, or a helper's importers,
 * REQ-GATE-116). An edit that only widens an allowlist passes on base (the new entry is harmless there) but
 * breaks the old test once the change adds the file the allowlist must name. A run the machine slept through twice
 * gives neither answer: it returns that run, with `hostSlept` (REQ-GATE-122) or `nodeReplaced` (REQ-GATE-123).
 */
function oldTestFailsOnHead(ctx, p, run) {
  const { repo, base, config } = ctx;
  if (!fileMode(base, p, repo)) return false;
  // Only an edit that deletes nothing. Whether an added line weakens the test (a `return;` before the broken assertion,
  // a value that makes `assert.ok(` always pass) is not decidable from text; the test-edits review decides it.
  const diff = git(['diff', '-U0', '--no-textconv', base, ctx.head, '--', p], repo)
    .split('\n')
    .filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l));
  if (!diff.length || diff.some((l) => l.startsWith('-'))) return false;
  return ctx.onHead((dir) => {
    let saved = null; // the head file, put back after the run
    const err = writeInside(dir, p, (t) => {
      saved = existsSync(t) ? { data: readFileSync(t), mode: statSync(t).mode & 0o777 } : null;
      const blob = showBlob(base, p, repo);
      writeFileSync(t, blob.data);
      chmodSync(t, blob.mode === '100755' ? 0o755 : 0o644);
    });
    if (err) return false;
    const r = runChecked(ctx, 'test-edit-proof', filesCommand(config, run), dir, {}, { test: true, suite: true });
    writeInside(dir, p, (t) => {
      if (saved) {
        writeFileSync(t, saved.data);
        chmodSync(t, saved.mode);
      } else unlinkSync(t);
    });
    if (noVerdict(r)) return r; // REQ-GATE-122, REQ-GATE-123: neither answer; the caller fails the stage with its rule
    return r.code !== 0 && !inconclusive(r);
  });
}

/** The cross-family verdict on edited existing tests (REQ-GATE-44), on the candidate's own diff (REQ-GATE-40). */
const testEdits = (ctx) =>
  ctx.testEdits?.length ? testEditStage({ ...ctx, files: ctx.testEdits, checkout: (fn) => ctx.onHead((dir) => fn(dir)) }) : null;

export const listFiles = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)));

// A failing test as the usual runners print it (REQ-RUN-46): pytest summary, unittest, TAP, go test, then the spec
// reporters' fail marks (node:test, vitest, playwright, jest). Output markers only; the core still knows no language.
const FAILED_TEST = [
  /^(?:FAILED|ERROR) (\S+)/,
  /^(?:FAIL|ERROR): (.+)$/,
  /^not ok \d+ - (.+?)(?: # .*)?$/,
  /^--- FAIL: (\S+)/,
  /^[✖✗✘×●] +(.+)$/u,
  /^FAIL +(?:\S+ > )?(.+)$/, // vitest and jest summary: `FAIL  <file> > <suite> > <test>`, the test as the fail marks print it
];
// A trailing timing: `(12ms)` as node:test prints it, or bare `6ms` / `1.2s` as vitest's verbose reporter does.
const DURATION = /\s*\(\d+(?:\.\d+)?\s*m?s\)$|\s+\d+(?:\.\d+)?\s*m?s$/;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
// Playwright's closing summary (REQ-RUN-46d): a `<n> failed` line, then one `[project] › file:line:col › title` per test.
const PW_FAILED = /^\d+ failed$/;
const PW_ENTRY = /^\[[^\]]+\] › \S+:\d+:\d+ › (.+)$/u;

/** The failing test names in a test run's output (REQ-RUN-46), without timings; a header such as `failing tests:` is none. */
export function failingTests(out) {
  const names = new Set();
  let summary = false; // inside Playwright's `<n> failed` list, which ends at its first other line
  for (const raw of out.split('\n')) {
    const line = raw.replace(ANSI, '').trim();
    const entry = summary ? PW_ENTRY.exec(line)?.[1] : undefined;
    summary = PW_FAILED.test(line) || Boolean(entry);
    const name = (entry ?? FAILED_TEST.map((re) => re.exec(line)?.[1]).find(Boolean))?.replace(DURATION, '').trim();
    if (name && !name.endsWith(':')) names.add(name);
  }
  return [...names];
}

/**
 * The folders a card's paths are under (REQ-RUN-92), each with a trailing `/`, in order and without repeats: the path
 * segments before the first one with a glob character, less the file name. A path with no such folder (one that starts
 * with a glob, or a file at the root) adds none, so a card whose paths are all at the root has no folders.
 */
export function cardFolders(paths) {
  const folders = paths.map((p) => {
    const segs = p.replaceAll('\\', '/').split('/');
    const glob = segs.findIndex((s) => /[*?[\]{}]/.test(s));
    const fixed = glob < 0 ? segs.slice(0, -1) : segs.slice(0, glob);
    return fixed.filter(Boolean).join('/');
  });
  return [...new Set(folders.filter(Boolean).map((f) => `${f}/`))];
}

/**
 * Copy held-out files into a checkout of ref and run the held-out command. Never overwrites a file. Head runs in the
 * gate's shared head checkout (REQ-GATE-57), base in the shared base checkout red proof uses (REQ-GATE-90); each is
 * reset before the stage, so no file another stage overlaid is left.
 */
function runHeldOut(ctx, ref, files, limitSec = null) {
  const { repo, base, head, card, config, clock, onHead, onBase } = ctx;
  const shared = { [head]: onHead, [base]: onBase }[ref];
  const checkout = shared ?? ((fn) => withTempWorktree(repo, ref, (dir) => fn(dir, { installed: prepareCheckout(repo, dir, config) })));
  return checkout((dir, { installed }) => {
    if (installed) {
      const { rule, ...extra } = installProblem(installed);
      return { error: rule, extra };
    }
    for (const rel of files) {
      if (existsSync(join(dir, rel))) return { error: 'held-out-overwrite' };
      if (writeInside(dir, rel, (t) => copyFileSync(join(card.heldOut, rel), t))) return { error: 'unsafe-path' };
    }
    // Only the command is timed, on the awake clock: the base limit comes from it (REQ-GATE-112).
    const start = clock();
    const r = runChecked(ctx, 'held-out', heldOutTestCommand(config, files), dir, {}, { test: true, limitSec });
    return { ...r, ms: Math.round(clock() - start) };
  });
}

const HELD_OUT_BASE_FLOOR_SEC = 120; // the shortest base limit (REQ-GATE-112): a slow start on base is no hang
const HELD_OUT_BASE_FACTOR = 5; // times the head run's awake time (REQ-GATE-112)

/**
 * The awake-time limit of the held-out run on base (REQ-GATE-112): the larger of 120 s and 5 times the head run's
 * `headMs`, rounded up to a second, never past the `testTimeoutSec` every held-out run has (REQ-GATE-75).
 */
export const heldOutBaseLimitSec = (headMs, config) =>
  Math.min(
    commandLimitSec(null, config, { test: true }),
    Math.max(HELD_OUT_BASE_FLOOR_SEC, Math.ceil((HELD_OUT_BASE_FACTOR * headMs) / 1000)),
  );

const HELD_OUT_AUTHOR_BASE_SEC = 600; // the author's base check (REQ-RUN-98): no head run exists yet to scale from

/** The awake-time limit of `keel run`'s base check of authored held-out tests (REQ-RUN-98): 600 s, or testTimeoutSec when less. */
export const heldOutAuthorLimitSec = (config) => Math.min(commandLimitSec(null, config, { test: true }), HELD_OUT_AUTHOR_BASE_SEC);

/** Why a held-out run on base was stopped at `limitSec` (REQ-GATE-112, REQ-RUN-98). */
export const hangsOnBase = (limitSec) =>
  `on base were stopped at ${limitSec} s of awake time: a loop waits for a state base never reaches; give each loop a step limit so it fails on base`;

/**
 * The held-out rules that need only the card and the file system (REQ-GATE-10, REQ-GATE-120): `held-out-required`,
 * `held-out-missing` and `held-out-empty`. The gate runs this right after its static checks, before any install or
 * command, so a card fault costs seconds, not a suite run. Null when nothing is wrong or no held-out tests are due.
 */
function heldOutCard(ctx) {
  const { card, config } = ctx;
  if (!card.heldOut) {
    if (!(config.heldOutRequired.includes(card.size) && needsProof(card))) return null;
    // An issue card gated by `keel gate --card <ISSUE-ID>` names the dir `keel run` writes (REQ-CARD-18).
    const where = card.heldOutExpected
      ? {
          expected: card.heldOutExpected,
          detail: `no held-out tests: keel run writes them to ${card.heldOutExpected}, which does not exist`,
        }
      : {};
    return fail('held-out', 'held-out-required', { size: card.size, ...where });
  }
  if (!isAbsolute(card.heldOut) || !existsSync(card.heldOut)) return fail('held-out', 'held-out-missing');
  if (!listFiles(card.heldOut).length) return fail('held-out', 'held-out-empty');
  return null;
}

/**
 * Held-out tests (REQ-GATE-10): required for M/L bug/feature cards. They must pass on head and, for
 * bug/feature, fail on base — which also proves they ran. Problems never carry the path. `heldOutCard` already
 * passed, so a card with no `heldOut` here needs none.
 */
function heldOut(ctx) {
  const { base, head, card, config } = ctx;
  if (!card.heldOut) return null;
  const files = listFiles(card.heldOut);
  const onHead = runHeldOut(ctx, head, files);
  if (onHead.error) return fail('held-out', onHead.error, onHead.extra);
  if (noVerdict(onHead)) return { ...noVerdictFail('held-out', onHead), privateOutput: tail(onHead.out) }; // REQ-GATE-122
  // A run stopped at its limit is not a failing test (REQ-GATE-75): name the limit, never `failing: []`.
  if (onHead.timedOut)
    return {
      ...fail('held-out', 'command-timeout', { detail: timeoutDetail('held-out', commandLimitSec(null, config, { test: true }), true) }),
      privateOutput: tail(onHead.out),
    };
  // The names come from the full output: runners print them before long stacks, past the stored tail (REQ-RUN-46c).
  if (onHead.code !== 0)
    return { ...fail('held-out', 'held-out-fails-on-head'), privateOutput: tail(onHead.out), failing: failingTests(onHead.out) };
  if (needsProof(card)) {
    // A synchronous loop that waits for the feature never ends on base, and no runner can time out its own worker:
    // the limit comes from the head run, so a hang costs minutes, not testTimeoutSec (REQ-GATE-112).
    const limitSec = heldOutBaseLimitSec(onHead.ms, config);
    const onBase = runHeldOut(ctx, base, files, limitSec);
    if (onBase.error) return fail('held-out', onBase.error, onBase.extra);
    if (noVerdict(onBase)) return { ...noVerdictFail('held-out', onBase), privateOutput: tail(onBase.out) }; // REQ-GATE-122
    if (onBase.timedOut)
      return {
        ...fail('held-out', 'held-out-hangs-on-base', {
          detail: `the held-out tests passed on head in ${Math.ceil(onHead.ms / 1000)} s, but ${hangsOnBase(limitSec)} (REQ-GATE-112)`,
        }),
        privateOutput: tail(onBase.out),
      };
    if (onBase.code === 0 || inconclusive(onBase)) return { ...fail('held-out', 'held-out-not-executed'), privateOutput: tail(onBase.out) };
    return { name: 'held-out', pass: true, problems: [], privateOutput: tail(onHead.out), ...sleptOf(onHead, onBase) };
  }
  return { name: 'held-out', pass: true, problems: [], privateOutput: tail(onHead.out), ...sleptOf(onHead) };
}

/**
 * Mutation testing (REQ-GATE-20): red proof shows a new test fails on base, not that it is strong. The configured
 * command gets the changed non-test files in KEEL_CHANGED_FILES (newline-separated) on a fresh checkout of head;
 * a non-zero exit fails the stage, and its output (the surviving mutants) goes to the next attempt.
 */
function mutation(ctx) {
  const { card, config, changed } = ctx;
  if (!config.mutation || !needsProof(card)) return null;
  const files = changed.filter((f) => f.status !== 'D' && !matchesAny(f.path, config.testGlobs)).map((f) => f.path);
  if (!files.length) return null;
  return ctx.onHead((dir, { installed }) => {
    if (installed) return installFailed('mutation', installed);
    const r = runChecked(ctx, 'mutation', config.mutation, dir, { KEEL_CHANGED_FILES: files.join('\n') });
    return headResult('mutation', r, 'mutants-survived');
  });
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * A receipt as previousReview needs it, or null. Receipts sit where candidate code could write, and a concurrent gate
 * may still be writing one, so a file that is not JSON, or has no commit SHA head, date, or results list, is not a
 * receipt, nor is anything but a regular file (REQ-GATE-23). The head goes to git, so it must be a SHA, not an option.
 */
export function readReceipt(file) {
  // Only a regular file: a directory throws, and a FIFO would block the gate forever (REQ-GATE-23).
  if (!statSync(file).isFile()) return null;
  let r;
  try {
    r = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    // REQ-GATE-23: a file that is not JSON is not a receipt; any other read error stays visible.
    if (e instanceof SyntaxError) return null;
    throw e;
  }
  if (!isObject(r) || typeof r.head !== 'string' || !SHA.test(r.head) || !Array.isArray(r.results)) return null;
  return Number.isFinite(Date.parse(r.at)) ? r : null;
}

/**
 * The newest earlier review of this card whose head is an ancestor of `head` (REQ-GATE-23), or of a commit `continues`
 * names (the failed attempts whose work `head` carries uncommitted, REQ-RUN-69): its blocking findings, its low and info
 * notes, and the diff since. A commit is its own ancestor, so a re-gate of an unchanged head gets that head's findings. The file prefix only narrows the read: `feature-` also matches `feature-fix-…`, so the receipt's
 * own card id decides. Receipts are written by Keel but sit where candidate code could write; a forged one only changes the
 * reviewer's prompt, which the candidate's diff can already do, and a malformed one is skipped (readReceipt).
 */
function previousReview(receiptDir, card, head, repo, continues = []) {
  if (!receiptDir || !existsSync(receiptDir)) return null;
  const receipts = readdirSync(receiptDir)
    .filter((f) => f.startsWith(`${card.id}-`) && f.endsWith('.json'))
    .map((f) => readReceipt(join(receiptDir, f)))
    .filter((r) => r && r.card === card.id)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  for (const r of receipts) {
    const review = r.results.find((x) => isObject(x) && x.name === 'review' && x.reviewer);
    if (!review || !Array.isArray(review.problems) || !review.problems.every(isObject)) continue;
    if (review.problems.some((p) => p.rule === 'review-unavailable')) continue;
    // Low and info notes travel with the blocking findings (REQ-GATE-23); a receipt written before notes existed has none.
    if (review.notes !== undefined && !(Array.isArray(review.notes) && review.notes.every(isObject))) continue;
    // A missing commit (garbage-collected) fails the ancestry check too, so `git diff` below never sees it.
    const leads = [head, ...continues.filter((c) => SHA.test(c))];
    if (!leads.some((to) => exec('git', ['merge-base', '--is-ancestor', r.head, to], repo).status === 0)) continue;
    const findings = [...review.problems.filter((p) => p.rule === 'review-finding'), ...(review.notes ?? [])];
    return { head: r.head, findings, delta: git(['diff', '--text', '--no-textconv', r.head, head], repo) };
  }
  return null;
}

/**
 * Time a stage (REQ-GATE-45): a stage that yields one result untimed gets the stage's wall time. Stages with several
 * results (static, candidate checks) time their own commands; the slot wait is outside, since `run` starts after it.
 */
function timed(fn, clock) {
  const start = clock();
  const out = fn();
  if (out.length === 1 && out[0] && typeof out[0].ms !== 'number') out[0].ms = Math.round(clock() - start);
  return out;
}

/**
 * The lock of the parked worktree `dir` is in (REQ-CLEAN-7): `<stateDir>/locks/<name>` for a dir at or under
 * `<stateDir>/worktrees/<name>`, compared as real paths (macOS /var is /private/var); null for any other dir.
 */
function parkedLock(dir) {
  const root = join(stateDir(), 'worktrees');
  if (!existsSync(root)) return null; // no parked worktree yet, so dir is not one
  const rel = relative(realpathSync(root), realpathSync(dir));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return join(stateDir(), 'locks', rel.split(sep)[0]);
}

/**
 * Run the gate on the committed HEAD of repo against base. Stops at the first failing stage.
 * Returns the receipt; writes it when receiptDir is set. In a parked worktree it holds the worktree's lock until it
 * returns, so no cleanup removes the worktree under it (REQ-CLEAN-7).
 */
export function gate(opts) {
  const { repo } = opts;
  if (!existsSync(repo)) return gateHeld(opts); // fails as before: no dir to hold or to lose
  const lock = parkedLock(repo);
  const release = lock ? holdGateLock(lock) : () => {};
  try {
    return gateHeld(opts);
  } catch (e) {
    // REQ-GATE-76: with its repo dir gone every git spawn fails with a bare ENOENT; name the cause instead.
    if (!existsSync(repo)) throw new Error(`repo dir ${repo} was removed during the gate`, { cause: e });
    throw e;
  } finally {
    release();
  }
}

/**
 * The `- <branch>` lines of a card's `## Members` section, up to the next `## ` heading: the branches of a combined
 * train card (REQ-SHIP-4), recorded in the receipt (REQ-GATE-97). A card with no such section has none.
 */
function trainMembers(text) {
  const section = /^## Members[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text ?? '')?.[1] ?? '';
  return [
    ...new Set(
      section
        .split('\n')
        .map((l) => /^-\s+(\S+)\s*$/.exec(l.trim())?.[1])
        .filter(Boolean),
    ),
  ];
}

/** The gate itself, run by `gate` with the parked worktree's lock held (REQ-CLEAN-7). */
function gateHeld({
  repo,
  base,
  card,
  config,
  receiptDir,
  cacheDir = null,
  reviewer = null,
  spendFile = null,
  waitReviewHours = 0,
  sleep = sleepMs,
  now = () => new Date(), // the clock a reviewer's reset time (REQ-GATE-28) and a quarantine's day (REQ-GATE-115) are read against; a test sets its own
  clock = awakeNow, // the clock stage times are read on: awake time, not wall time (REQ-GATE-69); a test sets its own
  suspended = suspendedNow, // the ms the watchdogs counted suspended so far, read around each run (REQ-GATE-122); a test sets its own
  nodePath = process.execPath, // this process's node, which a Homebrew upgrade can delete (REQ-GATE-123); a test sets its own
  log = () => {},
  slotDir = null,
  sampleLoad = machineLoad(slotDir), // the REQ-GATE-109 load reading; a test sets its own
  flaky = [],
  continues = [], // commits whose work this head carries uncommitted, set by `keel run` only (REQ-RUN-69, REQ-GATE-23)
}) {
  const head = revParse('HEAD', repo);
  const baseSha = revParse(base, repo);
  const results = [];
  const failed = () => results.some((r) => !r.pass);

  if (isDirty(repo)) results.push(fail('clean-tree', 'uncommitted-changes'));
  // Fail before any slot wait when the checks cannot find their dependencies (REQ-GATE-49).
  const missing = missingShared(repo, config);
  if (missing.length) {
    const why = (d) => `missing ${d} in ${repo}: install dependencies there or set "install" in keel.json`;
    results.push({ name: 'prepare', pass: false, problems: missing.map((d) => ({ rule: 'missing-shared-dir', path: d, detail: why(d) })) });
  }
  // What the candidate changed is measured from where it left the base (REQ-GATE-40): a merge applies exactly that, so
  // work the base gained since is never read as the candidate's. Policy and the red proof still use the base itself.
  const from = forkPoint(baseSha, head, repo);
  const ctx = {
    repo,
    base: baseSha,
    from,
    head,
    card,
    config,
    cacheDir,
    reviewer,
    spendFile,
    clock,
    suspended,
    nodePath,
    log,
    now,
    sampleLoad,
    receiptDir,
    previous: previousReview(receiptDir, card, head, repo, continues),
    changed: failed() ? [] : changedFiles(from, head, repo),
  };
  // A changed lockfile needs its own install; a linked dir would test the old packages (REQ-GATE-70).
  const deps = failed() ? [] : changedDependencies(repo, config, ctx.changed);
  if (deps.length) {
    const why = ({ dir, path }) =>
      `${path} changed, but keel.json sets no "install", so the checks would run on the ${dir} installed in ${repo}: set "install" in keel.json`;
    results.push({
      name: 'prepare',
      pass: false,
      problems: deps.map((d) => ({ rule: 'dependencies-changed', path: d.path, detail: why(d) })),
    });
  }
  // Every head stage runs in one checkout of head, prepared once and reset between stages (REQ-GATE-57, -58); red
  // proof and test-edit proof share one checkout of base the same way (REQ-GATE-61, -62).
  const improve = new Set();
  const lostSignIn = new Set();
  const shared = (ref, which) =>
    sharedWorktree(repo, ref, {
      prepare: (dir) => {
        const start = clock();
        const installed = prepareCheckout(repo, dir, config);
        return { installed, ms: Math.round(clock() - start) };
      },
      // Dependency dirs stay in place; other install outputs are restored to their post-install contents after each reset.
      keep: config.shareDirs,
      preservePrepared: Boolean(config.install),
      // A check may delete a linked dir (`git clean` keeps it, but cannot bring it back); link it again (REQ-GATE-111).
      afterReset: (dir) => {
        if (!config.install) linkShared(repo, dir, linkedDirs(config));
      },
      onFallback: (e) =>
        improve.add(
          `IMPROVE: the shared ${which} checkout could not be reset, so a stage ran in a fresh worktree (REQ-GATE-59): ${e.message.split('\n')[0]}`,
        ),
    });
  const headTree = shared(head, 'head');
  const baseTree = shared(baseSha, 'base');
  ctx.onHead = (fn) => headTree.use(fn);
  ctx.onBase = (fn) => baseTree.use(fn);
  // Nothing to certify: a no-op head must not pass as work done (REQ-GATE-19, found when a no-op card passed in pilot round 2).
  if (!failed() && !ctx.changed.length) results.push(fail('changes', 'no-change'));
  // The change's test scope, read once from git (REQ-GATE-103), and what its test runs get of the changed paths
  // (REQ-GATE-98, -99). A gate that already failed runs no command, so it needs neither.
  ctx.scope = failed() ? null : testScope(ctx);
  ctx.changedPaths = changedPathsEnv(ctx.scope, ctx.changed);
  // Stages that run the project's commands queue for a machine-wide slot (REQ-GATE-29).
  const heavy = new Set([candidateStages, redProof, testEditProof, heldOut, mutation]);
  // One start time for every stage, so a started gate keeps its place in the queue (REQ-SLOT-3).
  const slots = slotDir
    ? {
        dir: slotDir,
        cap: fixedSlots(),
        since: Date.now(),
        log,
        holdMs: OPEN_HOLD_MS,
        ...(config.gateCores ? { coresPerGate: config.gateCores } : {}),
      }
    : null;
  // The reviewer reads the candidate's own diff (REQ-GATE-40), in the shared head checkout (REQ-GATE-57).
  const review = (c) => reviewStage({ ...c, base: c.from, checkout: (fn) => c.onHead((dir) => fn(dir)) });
  let waitMs = 0;
  let slotsTaken = 0;
  try {
    // The card-only held-out rules fail before any install or command runs (REQ-GATE-120).
    const stages = [
      staticChecks,
      heldOutCard,
      secretsStage,
      candidateStages,
      redProof,
      testEditProof,
      heldOut,
      mutation,
      testEdits,
      review,
    ];
    for (const stage of stages) {
      if (failed()) break;
      const run = () =>
        timed(() => {
          // A single proof row can cover several commands, including the baseline and both overlays.
          // Keep the shared context: static checks set testEdits and head checks set targeted for later stages.
          ctx.stageSleep = stage === candidateStages ? null : { suspendedMs: 0 };
          const rows = [stage(ctx)].flat().filter(Boolean);
          if (ctx.stageSleep?.suspendedMs && rows.length === 1) Object.assign(rows[0], ctx.stageSleep);
          return rows;
        }, clock);
      const asked = Date.now();
      const slotted = () => {
        waitMs += Date.now() - asked; // time queued for a gate slot (REQ-GATE-47)
        return run();
      };
      // Only the gate's first slot adds load; later stages take a slot back without the 30 s hold (REQ-SLOT-4).
      results.push(...(slots && heavy.has(stage) ? withGateSlot({ ...slots, first: !slotsTaken++ }, slotted) : run()));
    }
    // Same process, same head: only the stage whose reviewers were out runs again, then the stages after it, so no
    // stored receipt is trusted (REQ-GATE-28); the test-edit approver waits the same way (REQ-GATE-89).
    const last = results.at(-1);
    const again = new Map([
      ['review', [review]],
      ['test-edits', [testEdits, review]],
    ]).get(last?.name);
    if (waitReviewHours > 0 && again && last.problems.some((p) => p.rule === 'review-unavailable')) {
      const ms = resetWaitMs(last.unavailable ?? [], now());
      if (ms !== null && ms <= waitReviewHours * 3600 * 1000) {
        for (const line of signInFixes(last.unavailable)) {
          log(line); // fixing a sign-in beats the wait (REQ-GATE-53)
          lostSignIn.add(line); // the retry replaces this result, but the lost fallback stays on the receipt
        }
        const who = last.name === 'review' ? 'reviewer' : 'test-edit approver';
        log(`every ${who} is out; waiting ${Math.ceil(ms / 60000)} min for the reset, then the ${last.name} stage runs again`);
        sleep(ms);
        results.pop(); // every earlier result passed: the loop stops at the first failure
        for (const stage of again) {
          if (failed()) break;
          results.push(...timed(() => [stage(ctx)].flat().filter(Boolean), clock));
        }
      }
    }
  } finally {
    headTree.close(); // after the last head stage, on pass, fail, or throw (REQ-GATE-60)
    baseTree.close(); // after the last base stage, on pass, fail, or throw (REQ-GATE-63)
  }
  // Stages that failed an earlier gate of this same head pass here only as flaky (REQ-RUN-34).
  for (const r of results) if (r.pass && flaky.includes(r.name)) r.flaky = true;
  const receipt = {
    version: 3,
    card: card.id,
    kind: card.kind,
    size: card.size,
    base: baseSha,
    head,
    pass: !failed(),
    results,
    at: new Date().toISOString(),
  };
  const members = trainMembers(card.text);
  if (members.length) receipt.members = members; // REQ-GATE-97: `keel report --recur` counts these, not the train id
  receipt.waitMs = waitMs;
  receipt.timing = timingLine(results, waitMs); // REQ-GATE-45, REQ-GATE-47
  if (receiptDir) {
    try {
      mkdirSync(receiptDir, { recursive: true });
      writeFileSync(join(receiptDir, `${card.id}-${head}-${Date.now()}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
      // Stage times per repository beside the receipts, and what to speed up (REQ-GATE-46).
      receipt.improve = recordGateTimes(join(dirname(receiptDir), 'gate-times.jsonl'), {
        repo,
        card: card.id,
        head,
        pass: receipt.pass,
        results,
        waitMs,
      });
    } catch (error) {
      // REQ-RUN-38: callers must still account for a completed review when only receipt persistence failed.
      if (error && (typeof error === 'object' || typeof error === 'function')) error.gateReceipt = receipt;
      throw error;
    }
  }
  // A reviewer or test-edit approver that cannot sign in is a lost fallback, named even when another one answered
  // (REQ-GATE-53, REQ-GATE-89).
  const outs = results.filter((r) => ['review', 'test-edits'].includes(r.name)).flatMap((r) => r.unavailable ?? []);
  const signIn = [...new Set([...lostSignIn, ...signInFixes(outs)])];
  if (signIn.length) receipt.improve = [...(receipt.improve ?? []), ...signIn];
  if (improve.size) receipt.improve = [...(receipt.improve ?? []), ...improve];
  return receipt;
}

const restore = (p, base) =>
  `Fix: restore ${p.path} with \`git checkout ${base} -- ${p.path}\`; it defines what passing means. Put new tests in a new test file. If the card cannot be met without changing it, write KEEL_BLOCKED saying the card needs allowEdits: ${p.path}.`;

/**
 * One repair line per failed rule (REQ-RUN-19). A rule name alone did not stop the next tier from repeating the
 * violation: in the 2026-10-06 polls tier 1 changed the same existing test that failed tier 0.
 */
const REPAIR = {
  'existing-test-changed': restore,
  'verification-file-changed': restore,
  'runner-script-changed': restore,
  'package-scripts-changed': restore,
  'package-tool-config-changed': restore,
  'lockfile-integrity': (_p, base) =>
    `Fix: restore package-lock.json with \`git checkout ${base} -- package-lock.json\`, then run \`npm install --package-lock-only\`; do not delete and regenerate the lockfile.`,
  'bypass-marker': (p) =>
    `Fix: remove the marker at ${p.path}:${p.line} and fix what it hides; follow how existing files in this repo avoid it.`,
  'skip-marker': (p) => `Fix: remove the skip or focus marker at ${p.path}:${p.line}; every test must run.`,
  'out-of-scope': (p, base) =>
    `Fix: undo the change to ${p.path} (\`git checkout ${base} -- ${p.path}\`, or delete it if new); the card allows only its paths.`,
  'secret-detected': (p) =>
    `Fix: remove the secret-shaped value at ${p.path}:${p.line} (${p.detail}). A fixture must not assign a string literal to a name that holds token, secret, password or api_key: build the value from parts, read it from the environment, or rename it; the scan reads every commit.`,
  'no-test-changed': () => 'Fix: add a new test file with a test that fails on the current code and passes with your change.',
  'test-passes-on-base': (p) =>
    p.flaky
      ? 'Fix: the new test failed on the old code once and then passed (REQ-GATE-121), so it is flaky and proves nothing; make it fail every time on the missing behavior and pass every time with your change.'
      : p.testOnly
        ? 'Fix: the change is in test files only (or test files and docs, which the overlay leaves on base while the tests still pass), so overlaying the tests on base carries it and no new test can fail there. If the card asks for a fix in the tests only, its kind is wrong: write KEEL_BLOCKED saying it needs `kind: chore` (or infra) with each edited existing test in allowEdits. Else change the code the card names and assert that behavior.'
        : 'Fix: the new test passes on the old code too, so it proves nothing; assert the behavior the card changes.',
  'failure-not-in-new-tests': () =>
    'Fix: on the old code the failure must come from your new tests; make them run and fail on the missing behavior.',
  'mutants-survived': () => 'Fix: strengthen the tests so each surviving mutant above makes them fail.',
  'review-finding': (p) => `Fix: resolve the review finding at ${p.path}:${p.line}; if it is wrong, make the code or a test show why.`,
};

export const repairLines = (r, base) => [...new Set(r.problems.map((p) => REPAIR[p.rule]?.(p, base)).filter(Boolean))];

/** Short failure text for the next worker prompt: failing steps only, each with its repair line. Held-out details never leak. */
export function failureSummary(receipt, maxChars) {
  const text = receipt.results
    .filter((r) => !r.pass)
    .map((r) =>
      r.name === 'held-out'
        ? `## held-out\n${r.problems.map((p) => p.rule).join(', ')} (details withheld)`
        : [
            `## ${r.name}`,
            ...r.problems.map((p) => JSON.stringify(p)),
            ...repairLines(r, receipt.base),
            r.output ?? '',
            ...(r.retry ? [r.retry] : []),
          ].join('\n'),
    )
    .join('\n\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…(truncated)` : text;
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const CLOCK = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i;

/**
 * Milliseconds until the earliest reset time the unavailable reviewers named (REQ-GATE-26), read as the next such
 * local clock time, plus one minute; null when none named one (REQ-GATE-28).
 */
export function resetWaitMs(unavailable, now = new Date()) {
  const waits = unavailable
    .map((u) => CLOCK.exec(u.retryAt ?? ''))
    .filter(Boolean)
    .map(([, h, m, ap]) => {
      let hour = Number(h) % (ap ? 12 : 24);
      if (ap?.toLowerCase() === 'pm') hour += 12;
      const at = new Date(now);
      at.setHours(hour, Number(m ?? 0), 0, 0);
      if (at <= now) at.setDate(at.getDate() + 1);
      return at - now + 60000;
    });
  return waits.length ? Math.min(...waits) : null;
}
