import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { builderText, linkedDirs } from './config.js';
import { changedFiles, exec, git, isDirty, revParse, withTempWorktree } from './git.js';
import {
  failingTests,
  failureSummary,
  gate,
  heldOutTestCommand,
  inconclusive,
  linkShared,
  listFiles,
  prepareCheckout,
  repairLines,
  shell,
  staticStage,
  writeInside,
} from './gate.js';
import { isLeftoversCommit, leftoversMessage, onlyCommits } from './autoclean.js';
import { removeParkedWorktree } from './clean.js';
import { mergeReadiness } from './doctor.js';
import { GATE_CONTEXT, postGateStatus } from './status.js';
import { appendAttempt, readLedger, stateDir } from './ledger.js';
import { approveEdits, judgeHeldOut, reviewerFor } from './review.js';
import { spendFile } from './window.js';
import { matchesAny } from './scan.js';
import { addUsage, runWorker } from './workers.js';
import { acquireRunLock, runLockHeld } from './run-lock.js';

const BLOCKED_FILE = 'KEEL_BLOCKED';
const DONE_FILE = 'KEEL_DONE'; // the card is already satisfied (REQ-LINEAR-30)
const FOLLOWUP_FILE = 'KEEL_FOLLOWUP';
const MAX_FOLLOWUPS = 5;
const FOLLOWUP_KINDS = ['bug', 'feature', 'chore'];

const touchesProtected = (paths, config) => paths.some((p) => matchesAny(p.replace(/\*.*$/, 'x'), config.protected));

/** Start tier from size and protected paths (REQ-RUN-2). */
export function startTier(card, config) {
  let t = 0;
  if (card.size === 'L') t = Math.max(t, config.startTier.L);
  if (card.kind === 'infra' || touchesProtected(card.paths, config)) t = Math.max(t, config.startTier.protected);
  return Math.min(t, config.tiers.length - 1);
}

const LEARN_MIN_RUNS = 5; // fewer runs that started at a tier say nothing about its first-try pass rate
const LEARN_WINDOW = 20; // the most recent runs that started at a tier
const PROBE_AFTER = 10; // runs that started above a skipped tier before it is tried again
// First tries that say nothing about the model: the card, the provider, or Keel stopped them (REQ-RUN-21).
const NOT_THE_MODEL = new Set(['blocked', 'approved', 'quota', 'network', 'auth', 'config', 'harness-error']);
/**
 * A tier's identity in the ledger (REQ-RUN-35): rows keep it, so a reordered ladder cannot misread them. An exec tier is
 * its command too, since model and effort are optional there.
 */
export const tierLabel = (t) =>
  `${t.provider}/${t.model}/${t.effort}${t.provider === 'exec' ? `/${JSON.stringify(t.command ?? null)}` : ''}`;
const mean = (xs) => xs.reduce((n, x) => n + x, 0) / xs.length;
const usd = (x) => `$${x.toFixed(2)}`;

/**
 * Learned start tier (REQ-RUN-21). Cheapest-first saves only when the cheap attempt costs less than what it saves:
 * L < p × H, with p the tier's first-try pass rate and L, H the mean priced attempt cost at that tier and one up,
 * all from this repo's ledger. While that fails, start one tier higher. After PROBE_AFTER runs that started above a
 * skipped tier, try it again so its numbers stay current. Too little or unpriced data keeps the rule tier.
 */
export function learnedStart(rows, repo, ruleTier, config) {
  if (!config.learnStart) return { tier: ruleTier, note: null };
  // Authoring, a findings turn (REQ-RUN-38), and a refine turn (REQ-LED-17) are not attempts of a tier.
  const mine = rows.filter((r) => r.repo === repo && !['held-out-author', 'fix-findings', 'refine'].includes(r.role));
  // Rows are read by their tier label, not by the index they were written with (REQ-RUN-35): a row whose tier is no
  // longer on the ladder (-1) counts for none. A row with no label it can be matched by (no provider, an exec row
  // without tierLabel) and a ladder with twin labels keep the index.
  const labels = config.tiers.map(tierLabel);
  const unique = new Set(labels).size === labels.length;
  const at = (r) => {
    if (!unique) return r.tier;
    if (r.tierLabel) return labels.indexOf(r.tierLabel);
    return r.provider && r.provider !== 'exec' ? labels.indexOf(tierLabel(r)) : r.tier;
  };
  // A row without ruleLabel keeps how many tiers learning moved it (tier - ruleTier), measured from where it maps today.
  const ruleAt = (r) => {
    if (unique && r.ruleLabel) return labels.indexOf(r.ruleLabel);
    const i = at(r);
    return i === -1 ? -1 : i - ((r.tier ?? 0) - (r.ruleTier ?? 0));
  };
  const runs = new Map();
  // A resumed attempt re-gates a kept head without building (REQ-RUN-25): it says nothing about the tier's first try.
  // A first try that waited only for review (REQ-RUN-24) was not judged, so it is no failure either.
  for (const r of mine)
    if (r.attempt === 1 && !r.resumed && !r.pendingReview && !NOT_THE_MODEL.has(r.workerStatus) && !runs.has(r.run)) runs.set(r.run, r);
  const firsts = [...runs.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const priced = (tier) => mine.filter((r) => at(r) === tier && !r.resumed && typeof r.cost === 'number').map((r) => r.cost);
  let tier = ruleTier;
  let note = null;
  // A last-resort tier (REQ-RUN-52) is reached by escalation only: learning never starts a card on it.
  while (tier < config.tiers.length - 1 && !config.lastResort.includes(config.tiers[tier + 1].family ?? config.tiers[tier + 1].provider)) {
    const lastAt = firsts.findLastIndex((r) => at(r) === tier);
    // Only runs that learning moved above this tier count; a rule (L, protected) that starts higher says nothing.
    const skipped = firsts.slice(lastAt + 1).filter((r) => at(r) > tier && ruleAt(r) <= tier).length;
    if (lastAt !== -1 && skipped >= PROBE_AFTER) {
      note = `probe: tier ${tier} not tried first in the last ${PROBE_AFTER} runs`;
      break;
    }
    const started = firsts.filter((r) => at(r) === tier).slice(-LEARN_WINDOW);
    const L = priced(tier);
    const H = priced(tier + 1);
    if (started.length < LEARN_MIN_RUNS || !L.length || !H.length) break;
    const p = started.filter((r) => r.attemptPass).length / started.length;
    if (mean(L) < p * mean(H)) break;
    note = `learned: tier ${tier} passed first in ${started.filter((r) => r.attemptPass).length}/${started.length} runs; ${usd(mean(L))} ≥ ${Math.round(p * 100)}% × ${usd(mean(H))}`;
    tier += 1;
  }
  return { tier, note };
}

// Existing test files are locked (REQ-GATE-4): new tests go in a new test file, or the first attempt is wasted (REQ-RUN-14).
const NEW_TEST_FILE = "Put the new tests in a new test file. Do not edit any existing test file unless the card's allowEdits names it.";

const KIND_RULES = {
  bug: `First add a regression test that fails on the current code and names the requirement ID. Then fix the code. ${NEW_TEST_FILE}`,
  feature: `First add tests that fail on the current code, one per requirement, each naming its requirement ID. Then implement. ${NEW_TEST_FILE}`,
  refactor: 'Do not change any existing test file. Keep behavior identical; all existing tests must stay green.',
  ui: `Add a test (for example Playwright) that fails before the change when possible. Then implement. ${NEW_TEST_FILE}`,
  infra: 'Add or update a dry-run/plan check. Do not apply changes to real infrastructure.',
  chore: 'Keep behavior identical unless the card says otherwise.',
};

export function buildPrompt(card, config, failure, commits = '') {
  const scope = card.paths.length ? `Change only files matching: ${card.paths.join(', ')}.` : 'Change only files the card needs.';
  return [
    `You are the builder for card ${card.id} in this git worktree. Work autonomously; do not ask questions.`,
    KIND_RULES[card.kind],
    scope,
    'Never delete, skip, or weaken existing tests. Never add lint, type, or hook bypasses. No TODO placeholders.',
    `If the card is already satisfied by the current code, change nothing: write to the file ${DONE_FILE} in the worktree root one short paragraph naming the commit ("commit <sha>") or PR ("PR #<n>") that satisfied it, and stop. If the card is impossible as written, or a test or check is defective, do not work around it: write the reason in one short paragraph to the file ${BLOCKED_FILE} in the worktree root and stop. If an existing test asserts behavior the card changes, so it must change too, add one line per such file to ${BLOCKED_FILE}: allowEdits: <path>; another model may approve it and you continue.`,
    // Found work is filed for the loop, not done here or lost (REQ-RUN-26).
    `For real work outside this card (a defect, a missing test, a needed change), do not do it: append one line per item to the file ${FOLLOWUP_FILE} in the worktree root, as <bug|feature|chore>: <title> — <why, with path:line>.`,
    // Review findings are the most common gate failure; a self-review before the gate saves a cycle (REQ-RUN-43).
    'Before you finish, review your diff as a hostile reviewer would: list the input edge cases, saved or legacy data, error and catch paths, and external API limits it touches. For each, confirm a test covers it (for a behavior change, a test that fails without your change), and fix any gap.',
    // The gate runs the full checks; a worker re-running them too doubled wall time in pilot round 1 (REQ-RUN-15).
    `Before you finish, run only the checks that cover your change (the affected tests, lint or type checks on the files you changed). Do not run the full suite: the gate then runs: ${Object.values(config.checks).join(' ; ')}`,
    // Keel commits the worktree itself (REQ-RUN-7); a sandboxed worker cannot write a linked worktree's git dir (REQ-RUN-18).
    'Do not commit: leave your changes in the working tree. Keel commits them after you finish.',
    '',
    '# Card',
    builderText(card),
    // A fresh session on a kept branch must know the work is there (REQ-RUN-33).
    ...(commits ? ['', `# Your branch already has these commits:\n${commits}`, 'Build on them; do not redo their work.'] : []),
    ...(failure ? ['', '# The previous attempt failed the gate. Fix the root cause:', failure] : []),
  ].join('\n');
}

/** The prompt for a continued session (REQ-RUN-33): it already has the card and the rules, so only the failure. */
export const resumePrompt = (failure) =>
  [
    'Keel committed your changes and gated them.',
    '',
    '# The previous attempt failed the gate. Fix the root cause:',
    failure,
    '',
    `The same rules hold: do not commit; write ${BLOCKED_FILE} if the card cannot be met; file outside work in ${FOLLOWUP_FILE}.`,
  ].join('\n');

const CORRECTED = new Set(['locked', 'scope']);

/**
 * What a gate spent on models (REQ-LED-13): the review and the verdict on edited tests (REQ-GATE-44), summed; null
 * when neither ran. The cost is null when no part had one, and unpriced when a part spent tokens at no known price.
 */
export function reviewSpend(results) {
  const ran = results.filter((r) => r.name === 'review' || (r.name === 'test-edits' && (r.cost !== undefined || r.usage !== undefined)));
  if (!ran.length) return null;
  const edits = ran.find((r) => r.name === 'test-edits');
  const costs = ran.map((r) => r.cost).filter((c) => typeof c === 'number');
  return {
    reviewer: ran.find((r) => r.name === 'review')?.reviewer ?? edits?.reviewer ?? edits?.approval?.by ?? null,
    reviewCost: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
    reviewUsage: ran.reduce((u, r) => addUsage(u, r.usage ?? null), null),
    reviewUnpriced: ran.some((r) => r.unpriced),
  };
}

/**
 * The corrective turn's text (REQ-RUN-32): every locked or out-of-scope path with its rule, the rule to follow, and the
 * repair lines the gate would give (which keep the REQ-RUN-30 allowEdits way open for an edit the card truly needs).
 */
function correctiveText(failed, base) {
  const problems = failed.flatMap((r) => r.problems);
  return [
    'Keel checked your work before the full gate. These edits fail it:',
    ...problems.map((p) => `- ${p.rule}: ${p.path}${p.why ? ` (${p.why})` : ''}`),
    'Revert your edits to these locked files; put new tests in new files. Undo changes to files outside the card paths.',
    ...failed.flatMap((r) => repairLines(r, base)),
  ].join('\n');
}

/** A later call may continue a session only on the same CLI (REQ-RUN-33); for exec, the same command. */
const sameCli = (a, b) => a.provider === b.provider && (a.provider !== 'exec' || JSON.stringify(a.command) === JSON.stringify(b.command));

/** Two worker calls of one attempt as one (REQ-RUN-32): spend summed, unknown when either is unknown; the last call's outcome. */
function combine(a, b) {
  const sum = (x, y) => (x === null || y === null || x === undefined || y === undefined ? null : x + y);
  const usage =
    a.usage && b.usage
      ? {
          in: a.usage.in + b.usage.in,
          ...(a.usage.cacheWrite || b.usage.cacheWrite ? { cacheWrite: (a.usage.cacheWrite ?? 0) + (b.usage.cacheWrite ?? 0) } : {}),
          out: a.usage.out + b.usage.out,
          cached: a.usage.cached + b.usage.cached,
        }
      : null;
  return { ...b, usage, cost: sum(a.cost, b.cost), durationMs: a.durationMs + b.durationMs };
}

const authorPrompt = (card, defect, forbidden = []) =>
  [
    `You write held-out acceptance tests for card ${card.id} in this git worktree. Another agent implements the card later without seeing your tests; the gate then runs them.`,
    'Write tests only, in new test files, at least one per requirement, each naming its requirement ID. Do not change any other file and do not commit.',
    'Each test must fail on the current code because the required behavior is missing, and pass once the card is implemented as written.',
    'Test only behavior the card states, through interfaces the card or the existing code names. Do not depend on new internal names the card does not give.',
    // REQ-RUN-66: the builder writes its own fixtures; a shared support path would make the gate refuse to copy.
    'Put every support file you add (fixtures, data, helpers) under a directory or file name that starts with `heldout`, such as `tests/fixtures/heldout-<topic>/`, so the builder never writes the same path.',
    // A re-authoring after a defect check (REQ-RUN-46) must not write the same defect again.
    ...(defect
      ? ['', `A reviewer found the previous held-out tests for this card defective: ${defect}`, 'Do not repeat that defect.']
      : []),
    // A re-authoring after a collision (REQ-RUN-62): the builder creates these paths, so the gate could never copy a test there.
    ...(forbidden.length
      ? [
          '',
          `Do not write a file at ${forbidden.join(', ')}: the builder may create it. Use another file name; support files go under a \`heldout\` path.`,
        ]
      : []),
    '',
    '# Card',
    builderText(card),
  ].join('\n');

/** A card needs authored held-out tests when the gate will require them (REQ-GATE-10) and it names none (REQ-RUN-17). */
const needsAuthoring = (card, config) =>
  !card.heldOut &&
  config.heldOutAuthorTier !== null &&
  config.heldOutRequired.includes(card.size) &&
  ['bug', 'feature'].includes(card.kind);

/** A file a test runner discovers by its own name; support files (conftest.py, __init__.py, helpers) are not. */
const TEST_FILE = /\.(test|spec)\.[^.]+$|^test_.+\.py$|_test\.[^.]+$/i;

/**
 * The name an authored held-out test is kept under (REQ-RUN-17): `heldout_` before the file name, after a leading
 * `test_`, so the builder, which writes the obvious test file for the card, never takes the same path and makes the
 * gate refuse to overwrite it. Support files, and names that would no longer match `testGlobs`, keep their name.
 */
export function heldOutName(p, config) {
  const name = basename(p);
  if (!TEST_FILE.test(name)) return p;
  const renamed = join(
    dirname(p),
    name.replace(/^(test_)?/i, (prefix) => `${prefix}heldout_`),
  );
  return matchesAny(renamed, config.testGlobs) ? renamed : p;
}

/**
 * The heldOutName of each authored file, but only when the tests, renamed on the base checkout, still fail there as a
 * real failure that names a renamed file; otherwise the original names (a rename that breaks an import proves nothing).
 */
function keptNames(dir, added, config) {
  const renamed = added.map((p) => heldOutName(p, config));
  if (renamed.every((p, i) => p === added[i])) return added;
  const move = (from, to) => from.forEach((p, i) => p !== to[i] && renameSync(join(dir, p), join(dir, to[i])));
  move(added, renamed);
  const r = shell(heldOutTestCommand(config, renamed), dir, config);
  move(renamed, added);
  const ok = !inconclusive(r) && r.code !== 0 && renamed.some((p, i) => p !== added[i] && r.out.includes(basename(p)));
  return ok ? renamed : added;
}

/**
 * The kept held-out paths the card text names (REQ-RUN-62): the builder creates them, so the gate's no-overwrite rule
 * would stop every attempt. A path the base has needs no check: only files the author added are kept. Only the whole
 * path counts, optionally after `./`: `test_x.py` is not named by `tests/test_x.py`, nor `a/x.py` by `data/x.py`, and a
 * sentence's closing `.` ends the path.
 */
export const collisions = (card, kept) => {
  const text = builderText(card);
  return kept.filter((p) => new RegExp(`(?<![\\w./-])(?:\\./)?${RegExp.escape(p)}(?![\\w/-]|\\.\\w)`).test(text) || unmarkedSupport(p));
};

/**
 * A kept support file (not a test file a runner discovers) with no path segment that starts with `heldout`
 * (REQ-RUN-66). Its name cannot be changed without breaking the tests that load it, and the builder writes its own
 * fixtures for the card, often at the same obvious path, so the gate's no-overwrite rule would stop every attempt.
 */
export const unmarkedSupport = (p) =>
  !TEST_FILE.test(basename(p)) && !RUNNER_TEST.test(basename(p)) && !p.split('/').some((seg) => /^heldout/i.test(seg));

/**
 * Test files a runner finds by name that heldOutName leaves alone (Ruby specs; Java, Kotlin and C# names tie to the class
 * name): the default `testGlobs` file patterns beyond TEST_FILE. They are tests, not support files (REQ-RUN-66).
 */
const RUNNER_TEST = /_spec\.rb$|Tests?\.java$|Test\.kt$|Test\.cs$/;

/**
 * Held-out tests from the author tier (REQ-RUN-17), written on a temporary checkout of base the builder never sees.
 * They are kept only when they fail on base as a real test failure that names them, with `hash`, the run's card hash
 * before `heldOut` is set, beside them (REQ-RUN-63). When a kept path is one the card names, the author runs once more
 * with those paths forbidden (REQ-RUN-62). Returns the failure and its worker status, or null.
 */
function authorHeldOut(args) {
  const first = authorOnce(args);
  if (!first?.collision) return first;
  args.log(`held-out author wrote ${first.collision.join(', ')}, a path the builder may create; authoring again under another name`);
  const second = authorOnce({ ...args, forbidden: first.collision });
  if (!second?.collision) return second;
  return {
    failure: `the held-out author twice wrote a path the builder may create: ${second.collision.join(', ')}`,
    status: second.status,
  };
}

/** One author run (REQ-RUN-17): the failure and worker status, `collision` with the paths (REQ-RUN-62), or null. */
function authorOnce({ repo, card, hash, config, baseSha, runId, heldDir, log, defect = null, forbidden = [] }) {
  const index = config.heldOutAuthorTier;
  const t = config.tiers[index];
  log(`held-out ${defect || forbidden.length ? 're-author' : 'author'}: tier ${index} ${t.provider}/${t.model}/${t.effort}`);
  const row = {
    run: runId,
    card: card.id,
    repo: resolve(repo),
    base: baseSha,
    attempt: 0,
    role: 'held-out-author',
    tier: index,
    provider: t.provider,
    model: t.model,
    effort: t.effort,
    gatePass: false,
    head: null,
  };
  let status = null;
  try {
    const failure = withTempWorktree(repo, baseSha, (dir) => {
      const installed = prepareCheckout(repo, dir, config);
      if (installed) return `install failed:\n${installed.out.slice(-2000)}`;
      const w = runWorker(t, authorPrompt(card, defect, forbidden), dir, config);
      status = w.status;
      Object.assign(row, { workerStatus: w.status, usage: w.usage, cost: w.cost, durationMs: w.durationMs });
      if (w.status !== 'ok') return `author worker ${w.status}:\n${w.output}`;
      git(['add', '-A'], dir);
      const added = git(['diff', '--cached', '--name-only', '--diff-filter=A', '-z', baseSha], dir)
        .split('\0')
        .filter((p) => p && matchesAny(p, config.testGlobs));
      if (!added.length) return 'the author wrote no new test file';
      const r = shell(heldOutTestCommand(config, added), dir, config);
      const out = r.out.slice(-2000);
      if (inconclusive(r)) return `the authored tests did not run (exit ${r.code}):\n${out}`;
      if (r.code === 0) return `the authored tests pass on base, so they prove nothing:\n${out}`;
      if (!added.some((p) => r.out.includes(basename(p)))) return `the failure on base does not name an authored test file:\n${out}`;
      const kept = keptNames(dir, added, config);
      const collision = collisions(card, kept);
      if (collision.length) return { collision }; // Nothing is written, so a retry never reuses them (REQ-RUN-63).
      // The card hash goes first and comes back last, so a half-written set is never reused (REQ-RUN-63).
      rmSync(heldOutHashFile(heldDir), { force: true });
      rmSync(heldDir, { recursive: true, force: true }); // Only Keel's own per-card directory under its state dir.
      for (const [i, p] of kept.entries()) {
        mkdirSync(dirname(join(heldDir, p)), { recursive: true });
        copyFileSync(join(dir, added[i]), join(heldDir, p));
      }
      writeFileSync(heldOutHashFile(heldDir), `${hash}\n`);
      return null;
    });
    if (failure?.collision) return { collision: failure.collision, status };
    return failure ? { failure, status } : null;
  } finally {
    appendAttempt({ usage: null, durationMs: 0, workerStatus: 'harness-error', ...row });
  }
}

/**
 * The file that records the card hash a per-card held-out dir was authored for (REQ-RUN-63). It sits beside the dir,
 * not in it, so the gate never copies it into a checkout and the defect check never shows it as a test.
 */
const heldOutHashFile = (heldDir) => `${heldDir}.card-hash`;

/** Whether the per-card held-out dir holds tests authored for this card text (REQ-RUN-63). */
const heldOutFor = (heldDir, card) => {
  const file = heldOutHashFile(heldDir);
  return existsSync(heldDir) && existsSync(file) && readFileSync(file, 'utf8').trim() === cardHash(card);
};

/** The test names a held-out stage that failed on head names in `fullOutput` or its private output (REQ-RUN-46), or null. */
function heldOutFailing(receipt, fullOutput = null) {
  const r = receipt?.results.find((x) => x.name === 'held-out' && x.problems.some((p) => p.rule === 'held-out-fails-on-head'));
  // Colour is common in captured Vitest/Jest output. Remove terminal escapes before matching their FAIL markers;
  // otherwise two identical failures look unnamed and the defect check never runs (REQ-RUN-46a).
  const ansi = new RegExp(String.raw`\x1B\[[0-?]*[ -/]*[@-~]`, 'g');
  const output = (fullOutput ?? r?.privateOutput ?? '').replace(ansi, '');
  const vitest = output
    .split('\n')
    .map((line) => /^FAIL\s+(.+)$/.exec(line.trim())?.[1])
    .filter(Boolean);
  const names = [...new Set([...failingTests(output), ...vitest])];
  return r && names.length ? names : null;
}

/**
 * Re-run a held-out failure in a private scratch checkout when its 2,000-character receipt tail names no test
 * (REQ-RUN-46). The gate intentionally persists only that tail, so a fail mark before a long trace would otherwise be
 * lost. The complete output is used only to identify the failing test and never reaches a builder or the receipt.
 */
function fullHeldOutFailure({ repo, head, card, config }) {
  if (!head || !card.heldOut || !existsSync(card.heldOut)) return null;
  const files = listFiles(card.heldOut);
  if (!files.length) return null;
  return withTempWorktree(repo, head, (dir) => {
    if (prepareCheckout(repo, dir, config)) return null;
    for (const rel of files) {
      if (existsSync(join(dir, rel))) return null;
      if (writeInside(dir, rel, (target) => copyFileSync(join(card.heldOut, rel), target))) return null;
    }
    return shell(heldOutTestCommand(config, files), dir, config).out;
  });
}

/** The failure text after a held-out defect (REQ-RUN-46): it names no test, output, or reason, all held out (REQ-RUN-19). */
const HELD_OUT_REPLACED =
  'Keel found the held-out tests defective and replaced them; your work may already meet the card. Check it against every requirement, fix any gap, and leave correct work as it is.';

/**
 * The defect check (REQ-RUN-46): ask the other family whether the held-out tests, which failed the same way on two
 * builds, are defective; with it over its plan reserve (`reserved`) or out, another tier of the builder's family
 * (REQ-RUN-46a). On DEFECT, author new ones into `heldDir` (REQ-RUN-17), kept only when they fail on base. With no
 * judge, the row records why (REQ-RUN-46b). Returns true when the run goes on with the new set; false escalates.
 */
function checkHeldOut({ repo, card, hash, config, t, baseSha, runId, heldDir, named, wt, head, output, reserved, row, log }) {
  const files = listFiles(card.heldOut).map((path) => ({ path, text: readFileSync(join(card.heldOut, path), 'utf8') }));
  const { answer, why, ...spent } = judgeHeldOut({ config, builder: t, card, files, output, cwd: wt, head, reserved });
  Object.assign(row, { reviewCost: spent.cost, reviewUsage: spent.usage, reviewUnpriced: Boolean(spent.unpriced) }); // REQ-LED-13
  if (!answer) {
    row.heldOutNoJudge = why;
    log(`held-out check: no judge available (${why.replace(/^no verdict: /, '')}); escalating`);
    return false;
  }
  const verdict = { by: answer.by, reason: answer.reason, ...(answer.fallback ? { fallback: answer.fallback } : {}) };
  if (answer.fallback) log(`held-out check: ${answer.fallback.from} ${answer.fallback.status}, so ${answer.by} judged`);
  if (!answer.defect) {
    row.heldOutValid = verdict;
    log(`held-out tests valid per ${answer.by}; escalating`);
    return false;
  }
  row.heldOutDefect = verdict;
  log(`held-out tests defective per ${answer.by}: ${answer.reason}`);
  // Re-authoring empties Keel's per-card dir; a dir the card names is never replaced, so one that is or holds Keel's
  // per-card dir (or sits in it) keeps the old tests (REQ-RUN-46).
  if (named && overlaps(named, heldDir)) {
    row.heldOutDefect = { ...verdict, replaced: false };
    log(`held-out re-author skipped: the card names ${named}, which overlaps Keel's own held-out dir ${heldDir}; escalating`);
    return false;
  }
  const error = authorHeldOut({ repo, card, hash, config, baseSha, runId, heldDir, log, defect: answer.reason });
  if (!error) return true;
  row.heldOutDefect = { ...verdict, replaced: false };
  log(`held-out re-author failed, so the old tests stay; escalating:\n${error.failure}`);
  return false;
}

/** Whether two paths are the same dir or one holds the other, read through symlinks (from the nearest existing dir). */
function overlaps(a, b) {
  const real = (p) => {
    const rest = [];
    let dir = resolve(p);
    while (!existsSync(dir)) {
      rest.unshift(basename(dir));
      dir = dirname(dir);
    }
    return join(realpathSync(dir), ...rest);
  };
  const [x, y] = [real(a), real(b)];
  return x === y || x.startsWith(`${y}${sep}`) || y.startsWith(`${x}${sep}`);
}

function excludeShared(repo, dirs) {
  const file = resolve(repo, git(['rev-parse', '--git-common-dir'], repo).trim(), 'info', 'exclude');
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const missing = dirs.map((d) => `/${d}`).filter((e) => !current.split('\n').includes(e));
  if (missing.length) appendFileSync(file, `${current.endsWith('\n') || !current ? '' : '\n'}${missing.join('\n')}\n`);
}

/**
 * Commit whatever the worker left uncommitted (REQ-RUN-7). Returns an error text when hooks reject it or the worker left
 * the branch. A worker that left the branch fails this attempt only: the worktree goes back on the branch, its
 * uncommitted and untracked changes discarded, so the next tier starts from the last commit Keel made there.
 */
function commitLeftovers(wt, card, attempt, branch) {
  const current = exec('git', ['symbolic-ref', '-q', 'HEAD'], wt).stdout.trim();
  if (current !== `refs/heads/${branch}`) {
    git(['checkout', '-q', '-f', branch], wt);
    git(['clean', '-q', '-fd'], wt);
    return `worker left branch ${branch} (HEAD is ${current || 'detached'}); stay on it`;
  }
  if (!isDirty(wt)) return null;
  git(['add', '-A'], wt);
  const message = leftoversMessage(card, attempt);
  let r = exec('git', ['commit', '-q', '-m', message], wt);
  const lowered = lowerSubject(message);
  if (r.status !== 0 && lowered !== message && /\[subject-case\]/.test(`${r.stdout}${r.stderr}`)) {
    r = exec('git', ['commit', '-q', '-m', lowered], wt);
  }
  return r.status === 0 ? null : `commit failed (hooks?):\n${lastLines(`${r.stdout}${r.stderr}`, COMMIT_TAIL_LINES)}`;
}

/**
 * The commit message with the first letter of its subject (after `<type>(<id>): `) lower-cased (REQ-RUN-67):
 * commitlint's `subject-case` (config-conventional) rejects any subject that starts with an upper-case letter.
 */
const lowerSubject = (message) => message.replace(/^([^:\n]*: )(\p{Lu})/u, (_, prefix, first) => prefix + first.toLowerCase());

/** A rejected commit's summary keeps the end of its output, where a hook names what it rejected (REQ-RUN-65). */
const COMMIT_TAIL_LINES = 40;
const lastLines = (text, n) => text.trimEnd().split('\n').slice(-n).join('\n');

/** Statuses that say nothing about the work: the next tier, or the next run, continues it as it is (REQ-RUN-44). */
const KEEP_DIRTY = new Set(['ok', 'approved', 'auth', 'quota', 'network']);
const onBranch = (wt, branch) => exec('git', ['symbolic-ref', '-q', 'HEAD'], wt).stdout.trim() === `refs/heads/${branch}`;

/**
 * Commit what a worker that ended other than `ok` left behind (REQ-RUN-44), so the parked worktree is clean and the
 * cleanup can remove it (REQ-CLEAN-6). When a hook rejects the commit, the diff is saved as a patch under the state
 * dir and this run worktree only is reset to its HEAD (REQ-RUN-45). Returns the commit error, or null.
 */
function parkLeftovers(wt, card, attempt, branch, log) {
  const error = commitLeftovers(wt, card, attempt, branch);
  if (error) saveAndResetLeftovers(wt, card, attempt, branch, log);
  return error;
}

/** Save a rejected commit's staged diff and reset Keel's run worktree so it can be reaped (REQ-RUN-45). */
function saveAndResetLeftovers(wt, card, attempt, branch, log) {
  if (!onBranch(wt, branch) || !isDirty(wt)) return;
  const patch = git(['diff', '--binary', 'HEAD'], wt);
  const dir = join(stateDir(), 'leftovers');
  mkdirSync(dir, { recursive: true });
  // A later run of the same card never overwrites an earlier patch: `wx` fails when the file exists.
  let file;
  for (let n = 1; ; n++) {
    file = join(dir, `${card.id}-attempt-${attempt}${n === 1 ? '' : `-${n}`}.patch`);
    try {
      writeFileSync(file, patch, { flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  // Keel's own run worktree on its own keel/<card> branch, never the user's checkout; the work is in the patch.
  git(['reset', '-q', '--hard'], wt);
  git(['clean', '-q', '-fd'], wt);
  log(`attempt ${attempt}: the leftovers commit failed; saved the diff to ${file} and reset the worktree`);
}

/**
 * Work the worker found outside the card (REQ-RUN-26): read and remove FOLLOWUP_FILE so it is never committed.
 * Lines are `<kind>: <title> — <detail>`; a line without a known kind is a chore.
 */
function takeFollowUps(wt) {
  const file = join(wt, FOLLOWUP_FILE);
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n');
  rmSync(file);
  return lines
    .map((l) => l.trim().slice(0, 300))
    .filter(Boolean)
    .map((l) => {
      const m = /^([a-z]+):\s*(.*)$/i.exec(l);
      const known = m && FOLLOWUP_KINDS.includes(m[1].toLowerCase());
      const [title, ...rest] = (known ? m[2] : l).split(' — ');
      return { kind: known ? m[1].toLowerCase() : 'chore', title: title.trim(), detail: rest.join(' — ').trim() };
    })
    .filter((f) => f.title);
}

/** Add found work to `list`, keeping titles distinct (case-insensitive) and at most MAX_FOLLOWUPS (REQ-RUN-26). */
function addFollowUps(list, found) {
  for (const f of found) {
    if (list.length >= MAX_FOLLOWUPS) break;
    if (!list.some((x) => x.title.toLowerCase() === f.title.toLowerCase())) list.push(f);
  }
}

/**
 * The existing test files a blocked worker asks to edit (`allowEdits: <path>` lines, REQ-RUN-30). Every path must be a
 * test file that exists at base, is not a verification file (keel.json, runner configs), and is not allowed yet;
 * otherwise nothing is asked, so policy files never reach approval.
 */
function editRequest(reason, card, config, baseSha, wt) {
  const paths = [...reason.matchAll(/^allowEdits:\s*(.+)$/gim)].flatMap((m) => m[1].split(/[\s,]+/)).filter(Boolean);
  const ok = (p) =>
    exec('git', ['cat-file', '-e', `${baseSha}:${p}`], wt).status === 0 &&
    matchesAny(p, config.testGlobs) &&
    !matchesAny(p, config.verificationPaths) &&
    !matchesAny(p, card.allowEdits);
  return paths.length && paths.every(ok) ? [...new Set(paths)] : [];
}

/**
 * A worker that reports the card blocked leaves BLOCKED_FILE (REQ-RUN-13), or DONE_FILE when it is already satisfied
 * (REQ-LINEAR-30): a blocked stop whose reason says so, for `keel poll` to verify. Read and remove both so neither is
 * ever committed.
 */
function takeBlockedReason(wt) {
  const doneFile = join(wt, DONE_FILE);
  if (existsSync(doneFile)) {
    const done = readFileSync(doneFile, 'utf8').trim().slice(0, 2000);
    rmSync(doneFile);
    rmSync(join(wt, BLOCKED_FILE), { force: true });
    return `already satisfied: ${done || '(no evidence given)'}`;
  }
  const file = join(wt, BLOCKED_FILE);
  if (!existsSync(file)) return null;
  const reason = readFileSync(file, 'utf8').trim().slice(0, 2000);
  rmSync(file);
  return reason || '(no reason given)';
}

const stageDetail = (r) =>
  r.name === 'red-proof' && r.files?.length
    ? `failed on base, passes on head: ${r.files.join(', ')}`
    : r.name === 'held-out'
      ? 'path withheld'
      : r.name === 'review'
        ? `by ${r.reviewer}${r.notes?.length ? `; non-blocking: ${r.notes.map((n) => `${n.severity} ${n.path}:${n.line} ${n.text}`).join('; ')}` : ''}${r.unparsed?.length ? `; unparsed: ${r.unparsed.join('; ')}` : ''}`
        : '';

/**
 * PR body: what the gate proved, so review can start from the evidence (REQ-RUN-16). Held-out paths never
 * appear (REQ-GATE-10); a run with any unpriced attempt shows cost n/a rather than a low number.
 */
export function prBody({ card, receipt, tier, attempt, cost }) {
  const rows = receipt.results.map(
    (r) => `| ${r.name} | pass${r.flaky ? ' (flaky: failed once, passed on retry)' : ''} | ${stageDetail(r)} |`,
  );
  const closes = /^[A-Z]+-\d+$/.test(card.id) ? `\n\nCloses ${card.id}` : '';
  return [
    `Built by keel. Gate passed on ${receipt.head} against ${receipt.base}.`,
    '',
    '| Stage | Result | Evidence |',
    '| --- | --- | --- |',
    ...rows,
    '',
    `Passed on tier ${tier.index} (${tier.provider}/${tier.model}/${tier.effort}), attempt ${attempt} of the run; run cost ${cost === null ? 'n/a' : `$${cost.toFixed(2)}`}.${closes}`,
  ].join('\n');
}

/** Publish the branch and open a PR with argv only — card text never reaches a shell (REQ-RUN-4). */
function pushCertified(wt, branch, receipt) {
  if (git(['rev-parse', `refs/heads/${branch}`], wt).trim() !== receipt.head)
    return { ok: false, out: 'branch tip is not the certified commit' };
  const push = exec('git', ['push', '-u', 'origin', `${receipt.head}:refs/heads/${branch}`], wt);
  return { ok: push.status === 0, out: `${push.stdout}${push.stderr}` };
}

function openPr(wt, { branch, baseBranch, card, draft, body }) {
  const args = [
    'pr',
    'create',
    '--head',
    branch,
    '--base',
    baseBranch,
    '--title',
    card.title,
    '--body',
    body,
    ...(draft ? ['--draft'] : []),
  ];
  const pr = exec('gh', args, wt);
  return { ok: pr.status === 0, out: `${pr.stdout}${pr.stderr}`.trim() };
}

/**
 * Auto-merge policy (REQ-RUN-20, DESIGN §9): tested and reviewed, required checks on the base branch, and held-out
 * tests for a protected, infra, or L change. Otherwise the PR stays open (a draft when risky) with the reason. When
 * only GitHub auto-merge itself is unavailable, `selfMerge` marks the PR for `keel poll --merge` to merge (REQ-MERGE-1).
 */
function mergePolicy({ wt, baseBranch, config, receipt, needsReview }) {
  const ready = mergeReadiness({ repo: wt, branch: baseBranch, config });
  if (!ready.ready && !ready.fallback) return { state: 'off', reason: ready.reason };
  if (needsReview && !receipt.results.some((r) => r.name === 'held-out' && r.pass))
    return { state: 'off', reason: 'protected change without held-out tests' };
  return ready.ready ? { state: 'auto', reason: null } : { state: 'off', reason: ready.reason, selfMerge: true };
}

const SELF_MERGE_LINE = '; keel poll --merge merges this certified SHA itself once every check on it passes';

/** The PR body's `Auto-merge:` line for a merge state (REQ-RUN-20, REQ-MERGE-1); empty without `--merge`. */
const autoMergeLine = (m) =>
  m ? `\n\nAuto-merge: ${m.state === 'auto' ? 'on' : `off — ${m.reason}${m.selfMerge ? SELF_MERGE_LINE : ''}`}` : '';

/** The PR URL: the last line `gh pr create` printed. */
const prUrl = (prResult) => prResult.out.trim().split('\n').at(-1);

/** GitHub merges exactly the certified commit, and only after the required checks pass (REQ-RUN-20). */
function enableAutoMerge(wt, prResult, head) {
  if (!prResult?.ok) return { state: 'failed', reason: 'the PR was not opened' };
  const r = exec('gh', ['pr', 'merge', prUrl(prResult), '--auto', '--squash', '--match-head-commit', head], wt);
  // GitHub refused auto-merge on an open PR: `keel poll --merge` may still merge the certified SHA itself (REQ-MERGE-1).
  return r.status === 0
    ? { state: 'auto', reason: null }
    : { state: 'failed', reason: `${r.stdout}${r.stderr}`.trim().slice(-500), selfMerge: true };
}

/** Gate the worktree's HEAD for this card with the builder's cross-family reviewer. */
const gateWorktree = ({ wt, baseSha, card, config, t, reserved, log, flaky = [] }) => {
  const reviewConfig = withoutReservedReviewers(config, reserved);
  let receipt;
  try {
    receipt = gate({
      flaky,
      repo: wt,
      base: baseSha,
      card,
      config: reviewConfig,
      receiptDir: join(stateDir(), 'receipts'),
      cacheDir: join(stateDir(), 'cache'),
      reviewer: reviewerFor(reviewConfig, t),
      spendFile: spendFile(),
      slotDir: join(stateDir(), 'locks'), // REQ-GATE-29
      log,
    });
    for (const line of receipt.improve ?? []) log(line); // REQ-GATE-46
    return receipt;
  } catch (error) {
    // REQ-RUN-38: keep the completed gate evidence if a later improvement log fails.
    if (receipt && error && (typeof error === 'object' || typeof error === 'function')) error.gateReceipt ??= receipt;
    throw error;
  }
};

/** A review/approval ladder without providers held back by the current plan windows (REQ-PLAN-3). */
const withoutReservedReviewers = (config, reserved) => {
  if (!reserved?.size) return config;
  const tiers = config.tiers.filter((tier) => !reserved.has(tier.provider) && !reserved.has(tier.family ?? tier.provider));
  return tiers.length === config.tiers.length ? config : { ...config, tiers };
};

/** Record gate time and any completed review even when persistence after the review throws (REQ-RUN-38). */
const recordGateAccounting = (row, start, receipt) => {
  row.gateMs = Date.now() - start;
  const spent = reviewSpend(receipt?.results ?? []);
  if (spent) Object.assign(row, spent);
};

/** Everything a run spent so far: attempts, held-out authoring, review, findings turns (REQ-RUN-22); unpriced rows cannot count. */
const runSpent = (runId) =>
  readLedger()
    .filter((r) => r.run === runId)
    .reduce((n, r) => n + (typeof r.cost === 'number' ? r.cost : 0) + (typeof r.reviewCost === 'number' ? r.reviewCost : 0), 0);

const FIX_KINDS = ['bug', 'feature'];
// The path runs to the first `:<line> ` after it, so a path with spaces (`docs/quality gate.md:3`) keeps them (REQ-RUN-38).
const DISMISS = /^KEEL_DISMISS\s+(.+?):(\d+)\s+(.+)$/gm;

/** The text of the corrective turn on review notes (REQ-RUN-36). */
export const fixFindingsText = (notes) =>
  [
    'Keel committed your changes and the gate passed. The cross-family review left these findings below the blocking level:',
    ...notes.map((n) => `- ${n.severity} ${n.path}:${n.line} ${n.text}`),
    'Fix each one that is real, with a test where it is a behaviour; for one that is not real, reply why in KEEL_DISMISS lines (`KEEL_DISMISS <path>:<line> <reason>`) and change nothing for it.',
    `The same rules hold: do not commit; put new tests in new test files; write ${BLOCKED_FILE} if a fix cannot be made; file outside work in ${FOLLOWUP_FILE}.`,
  ].join('\n');

/**
 * One corrective turn on the review notes of a passing attempt (REQ-RUN-36), continuing the attempt's session
 * (REQ-RUN-33). Returns the receipt to accept and the turn's cost: the new one when the re-gate passes, else the earlier
 * passing one with the worktree reset to its head (REQ-RUN-37). Appends its own ledger row (REQ-RUN-38).
 */
function fixFindings({ wt, card, config, t, attempt, branch, baseSha, receipt, notes, session, row, followUps, reserved, log }) {
  const passed = receipt.head;
  log(`attempt ${attempt}: one corrective turn on ${notes.length} review note${notes.length === 1 ? '' : 's'} (tier ${row.tier})`);
  const { run, card: id, repo, base, tier, provider, model, effort, ruleTier, tierLabel: label, ruleLabel, cardHash, builderHash } = row;
  const out = {
    run,
    card: id,
    repo,
    base,
    attempt,
    tier,
    provider,
    model,
    effort,
    ruleTier,
    tierLabel: label,
    ruleLabel,
    cardHash,
    builderHash,
    role: 'fix-findings',
    notes: notes.length,
    head: passed,
    continued: true,
  };
  let why;
  let accepted = receipt;
  let gateStart = null;
  try {
    const w = runWorker(t, fixFindingsText(notes), wt, config, session.id);
    Object.assign(out, { workerStatus: w.status, usage: w.usage, cost: w.cost, durationMs: w.durationMs });
    if (w.session) out.session = w.session;
    out.dismissed = [...(w.text ?? '').matchAll(DISMISS)].map((m) => ({ path: m[1], line: Number(m[2]), reason: m[3].trim() }));
    const blocked = takeBlockedReason(wt);
    addFollowUps(followUps, takeFollowUps(wt));
    why = w.status !== 'ok' ? `worker ${w.status}` : blocked !== null ? 'the worker blocked' : commitLeftovers(wt, card, attempt, branch);
    if (!why && revParse('HEAD', wt) === passed && !isDirty(wt)) out.outcome = 'unchanged';
    if (!why && !out.outcome) {
      gateStart = Date.now();
      const next = gateWorktree({ wt, baseSha, card, config, t, reserved, log });
      recordGateAccounting(out, gateStart, next); // REQ-LED-13
      if (next.pass) {
        Object.assign(out, { outcome: 'fixed', head: next.head });
        accepted = next;
      } else
        why = `the gate failed (${next.results
          .filter((r) => !r.pass)
          .map((r) => r.name)
          .join(', ')})`;
    }
  } catch (error) {
    // REQ-RUN-37 allows this catch: an error in the optional turn (worker, commit, re-gate) must not lose the attempt
    // that already passed. It is logged and recorded on the row, never swallowed silently.
    if (gateStart !== null && out.gateMs === undefined) recordGateAccounting(out, gateStart, error.gateReceipt);
    why = `error: ${error.message}`;
    out.error = error.message.slice(0, 2000);
  }
  try {
    if (!out.outcome) {
      // REQ-RUN-37: never lose a passing result. This is Keel's own run worktree on its own keel/<card> branch, never
      // the user's checkout, so a hard reset to the head the gate passed is safe here. The worktree goes back on the
      // card's branch first, so a worker that switched branches or detached cannot make the reset move another ref.
      git(['checkout', '-q', '-f', branch], wt);
      git(['reset', '-q', '--hard', passed], wt);
      git(['clean', '-q', '-fd'], wt);
      log(`findings turn: ${why}; back to the passing head ${passed}`);
      out.outcome = 'reverted';
    }
  } catch (error) {
    // A worktree Keel cannot put back at the passing head cannot be accepted: the error goes on, after the row.
    Object.assign(out, { outcome: 'restore-failed', error: `restore: ${error.message}`.slice(0, 2000) });
    throw error;
  } finally {
    // Only a fixed, unchanged, or successfully reverted worktree retains an accepted receipt (REQ-RUN-37).
    const gatePass = ['fixed', 'unchanged', 'reverted'].includes(out.outcome);
    appendAttempt({ usage: null, durationMs: 0, workerStatus: 'harness-error', ...out, gatePass });
  }
  return { receipt: accepted, cost: out.cost ?? null };
}

/** Gate stages a cross-family model judges: an outage of either says nothing about the build (REQ-GATE-21, -44). */
const JUDGED_BY_MODEL = new Set(['review', 'test-edits']);

const MAX_NETWORK_RETRIES = 2; // A stronger model fixes nothing about a dropped connection; retry the same tier this many times first.

/** A red proof that proves the configured suite never ran the new tests cannot be repaired by a stronger model. */
function unseenTestFailure(receipt) {
  const problem = receipt?.results
    .find((result) => result.name === 'red-proof')
    ?.problems.find((candidate) => candidate.rule === 'test-passes-on-base' && typeof candidate.hint === 'string');
  if (!problem) return null;
  const files = Array.isArray(problem.files) && problem.files.length ? problem.files.join(', ') : 'the new test files';
  return `The configured test command did not run the new test files: ${files}. Set \`testFilesCommand\` or make \`testCommand\` run them.`;
}

/**
 * Next tier after a failure (REQ-RUN-3, REQ-RUN-6, REQ-RUN-11): quota moves to another provider; a
 * network failure retries the same tier up to MAX_NETWORK_RETRIES times, then escalates like an
 * ordinary error would (a persistent "network" failure is more likely a real provider outage the ladder
 * should still climb past); anything else climbs one tier. `networkRetries` is the count already used
 * at the current tier, passed by the caller since nextTier itself is stateless.
 */
export function nextTier(tiers, tier, floor, status, networkRetries = 0) {
  if (status === 'quota') {
    // At or above the floor, and never the provider that is out (REQ-RUN-6).
    const other = tiers.findIndex((t, i) => i > tier && i >= floor && t.provider !== tiers[tier].provider);
    return other === -1 ? null : other;
  }
  if (status === 'network' && networkRetries < MAX_NETWORK_RETRIES) return tier;
  return Math.max(floor, Math.min(tier + 1, tiers.length - 1));
}

/**
 * The tier to use when `reserved` providers are over a plan window (REQ-PLAN-3): `tier` itself when its provider is not
 * reserved, else the next tier the quota rule (REQ-RUN-6) gives that is not reserved either, or null.
 */
export function skipReserved(tiers, tier, floor, reserved, log = () => {}) {
  while (tier !== null && reserved.has(tiers[tier].provider)) {
    log(`tier ${tier} skipped: ${tiers[tier].provider} plan window ${reserved.get(tiers[tier].provider)}`);
    tier = nextTier(tiers, tier, floor, 'quota');
  }
  return tier;
}

/**
 * The first tier of a run under reserved providers: the start tier or the next usable one above it (REQ-PLAN-3), else
 * the nearest usable tier below it, never below the card's rule tier (REQ-PLAN-6). A learned start (REQ-RUN-21) is a
 * cost choice, not a floor, so a usable stronger-than-needed tier beats deferring the card.
 */
export function startReserved(tiers, tier, ruleTier, reserved, log = () => {}) {
  const up = skipReserved(tiers, tier, tier, reserved, log);
  if (up !== null) return up;
  for (let t = tier - 1; t >= ruleTier; t--) {
    if (reserved.has(tiers[t].provider)) continue;
    log(`start tier ${t}: tiers ${t + 1}..${tiers.length - 1} are on a provider over its plan window`);
    return t;
  }
  return null;
}

/**
 * The tier to retry after a failed attempt when every tier above it is reserved (REQ-PLAN-8): the highest tier at or
 * above `lowest` whose provider is not reserved, else null. Tiers above it are reserved, so it is at or below the tier
 * that failed.
 */
export function retryReserved(tiers, lowest, reserved, log = () => {}) {
  for (let t = tiers.length - 1; t >= lowest; t--) {
    if (reserved.has(tiers[t].provider)) continue;
    log(`tier ${t} retried: tiers ${t + 1}..${tiers.length - 1} are on a provider over its plan window`);
    return t;
  }
  return null;
}

/** The message `keel run` prints when it stops without a pass (REQ-RUN-13, REQ-RUN-49). */
export const describeStop = ({ stopped, failure, worktree }) => {
  const detail =
    stopped === 'blocked'
      ? `: the worker reports the card blocked:\n${failure}\n`
      : stopped === 'config' || stopped === 'auth' // REQ-RUN-49, REQ-RUN-50: the failure names the fix
        ? `:\n${failure}\n`
        : ' —';
  // The failure is already in the detail of these stops: not a second time after "no worktree kept" (REQ-RUN-51).
  const shown = detail.startsWith(':');
  return `STOPPED (${stopped})${detail} ${worktree ? `worktree kept at ${worktree}` : `no worktree kept${shown ? '' : `: ${failure}`}`}`;
};

/**
 * The reason a `keel run <ISSUE>` or `keel poll` pass prints after the outcome (REQ-RUN-51): the stop class and the first
 * line of the failure, or '' when the run passed or the pass built nothing.
 */
export const issueStopNote = (result) => {
  if (!result || result.pass || !result.stopped) return '';
  const first = String(result.failure ?? '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  return first ? ` (${result.stopped}: ${first.length > 200 ? `${first.slice(0, 199)}…` : first})` : ` (${result.stopped})`;
};

/** Attempt loop: cheapest tier first, escalate on failure, stop on auth, exhausted quota, or a blocked card. */
export function run({ repo, card, config, base = 'HEAD', pr = false, merge = false, reserved = new Map(), log = () => {} }) {
  const baseSha = revParse(base, repo);
  const baseBranch = base === 'HEAD' ? git(['symbolic-ref', '--short', 'HEAD'], repo).trim() : base.replace(/^origin\//, '');
  const branch = `keel/${card.id}`;
  const repoKey = createHash('sha256').update(resolve(repo)).digest('hex').slice(0, 8);
  const key = `${basename(repo)}-${repoKey}-${card.id}`;
  const wt = join(stateDir(), 'worktrees', key);
  const lock = join(stateDir(), 'locks', key);
  // A run in progress in that worktree: refuse with the worktree it holds; never remove it (REQ-RUN-10, REQ-RUN-48).
  if (existsSync(wt) && runLockHeld(lock)) throw new Error(`worktree exists: ${wt} — a keel run in progress holds it (${lock})`);
  const releaseLock = acquireRunLock(lock);
  try {
    const result = runLocked({ repo, card, config, base, baseSha, baseBranch, branch, wt, pr: pr || merge, merge, reserved, log });
    // A sign-in or quota stop leaves no worker output to inspect, only a worktree that would block the next run (REQ-RUN-51).
    // Every other stop keeps its worktree for inspection (REQ-RUN-5, -13, -24, -45); the next run frees a clean one.
    if (
      FREED_STOPS.has(result.stopped) &&
      !result.pendingReview &&
      result.worktree &&
      holdsNoWork({ repo, card, config, wt, branch, baseSha })
    ) {
      removeParkedWorktree({ repo, path: wt, branch });
      log(`removed empty worktree ${wt}: the run stopped before any change`);
      return { ...result, worktree: null };
    }
    return result;
  } finally {
    releaseLock();
  }
}

/** Identity of a card as written, so a kept head is reused only for the card it was built for (REQ-RUN-25). */
const hashOf = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const cardHash = hashOf;

/**
 * The last attempt of this card in this repo, when it stopped only for an unavailable reviewer (REQ-RUN-24) and its
 * head is still the clean tip of the card's worktree. `stale` is true when the base, the card, or the tier ladder
 * has changed since, so the head must be built again.
 */
function keptHead({ repo, card, config, baseSha, branch, wt }) {
  // Refine and held-out author turns are not build attempts: neither may hide a kept head (REQ-LED-17, REQ-RUN-41).
  const last = readLedger().findLast(
    (r) => r.card === card.id && r.repo === resolve(repo) && !r.poll && !['refine', 'held-out-author'].includes(r.role),
  );
  if (!last?.pendingReview) return null;
  if (!existsSync(wt)) {
    // The worktree is gone; a branch still at the kept head is Keel's own and is deleted so the card builds again.
    if (exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo).stdout.trim() === last.head) {
      git(['worktree', 'prune'], repo);
      git(['branch', '-D', branch], repo);
    }
    return null;
  }
  if (isDirty(wt)) return null;
  const tip = exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], wt).stdout.trim();
  // A deleted branch ref protects no work: the worktree is stale. A tip elsewhere may hold work Keel did not make.
  if (!tip) return { row: last, stale: true };
  if (tip !== last.head) return null;
  // The worktree must still have the kept branch checked out at that head, or the next worker would build elsewhere.
  const onHead =
    exec('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], wt).stdout.trim() === branch &&
    exec('git', ['rev-parse', 'HEAD'], wt).stdout.trim() === last.head;
  // The tier that built the head must be the same entry (provider, family, model, effort, command), so the author family
  // and the reviewer picked against it hold; the reviewer tier itself may change, that is why the run waited.
  const builder = config.tiers[last.tier];
  const stale = !onHead || last.base !== baseSha || last.cardHash !== cardHash(card) || !builder || last.builderHash !== hashOf(builder);
  return { row: last, stale };
}

/**
 * Whether an earlier run of this card kept the worktree (or only its branch) and it holds only Keel's own work
 * (REQ-RUN-48): on its own branch, clean, with no ignored file a person put there since, and every commit that no other
 * branch outside keel/* or remote holds is a `keel attempt <n> leftovers` commit (REQ-RUN-44) or held by a head Keel
 * gated for the card. A pending-review head or worktree with any other work stays for a human.
 */
function replaceableKept({ repo, card, config, branch, wt }) {
  const rows = cardRows(repo, card);
  const lastBuild = rows.findLast((r) => !r.role);
  // A held-out-author or other role row is enough evidence of the earlier run, but must not hide a pending-review build.
  if (lastBuild?.pendingReview) return false;
  if (existsSync(wt) && (!onBranch(wt, branch) || isDirty(wt) || placedLater(wt, rows, config).length)) return false;
  const commits = onlyCommits(repo, `refs/heads/${branch}`);
  // A leftovers commit is Keel's own evidence too: a run killed after it and before its ledger row wrote none.
  if (!rows.length && !commits.some((c) => isLeftoversCommit(card.id, c))) return false;
  // A worker that committed itself made a commit that a head Keel gated for this card holds.
  const heads = [...new Set(rows.map((r) => r.head).filter(Boolean))];
  const gated = (c) => heads.some((h) => exec('git', ['merge-base', '--is-ancestor', c.hash, h], repo).status === 0);
  return commits.every((c) => isLeftoversCommit(card.id, c) || gated(c));
}

/** This card's ledger rows in this repo (poll rows aside), oldest first. */
const cardRows = (repo, card) => readLedger().filter((r) => r.card === card.id && r.repo === resolve(repo) && !r.poll);

/**
 * Ignored files in a kept worktree changed after Keel's last ledger row for the card (REQ-RUN-48): a person put them
 * there, `git status` does not show them, and `git worktree remove --force` would delete them. Keel's own links to the
 * shared dirs (REQ-GATE-49) are not theirs. With no row, every other ignored file counts.
 */
function placedLater(wt, rows, config) {
  const since = Math.max(...rows.map((r) => Date.parse(r.at)).filter(Number.isFinite));
  const shared = new Set(config.shareDirs.map((d) => d.replace(/\/+$/, '')));
  return git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard'], wt)
    .split('\0')
    .filter((p) => p && !shared.has(p.replace(/\/+$/, '')) && lstatSync(join(wt, p)).mtimeMs > since);
}

/**
 * A kept `keel/<card id>` branch whose worktree is gone, as after a manual `git worktree remove` (REQ-RUN-48): deleted
 * when it holds only Keel's work or nothing beyond the base, so `git worktree add -b` can make it again; any other
 * work stops the run with the branch named.
 */
function freeOrphanBranch({ repo, card, config, branch, wt, baseSha, log }) {
  const tip = exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo).stdout.trim();
  if (!tip || existsSync(wt)) return;
  git(['worktree', 'prune'], repo); // the removed worktree's registration, so the branch counts as checked out nowhere
  const empty = exec('git', ['merge-base', '--is-ancestor', tip, baseSha], repo).status === 0;
  if (!empty && !replaceableKept({ repo, card, config, branch, wt }))
    throw new Error(
      `branch ${branch} exists without its worktree and holds work Keel did not make — inspect it, then: git branch -D ${branch}`,
    );
  git(['branch', '-D', branch], repo);
  log(`deleted branch ${branch} of an earlier run; its worktree ${wt} was removed`);
}

/** Stops that happen before the worker produced anything (REQ-RUN-51). */
const FREED_STOPS = new Set(['auth', 'quota']);

/**
 * Whether the card's worktree holds no work (REQ-RUN-51): its HEAD is its own `keel/<card id>` branch, it has no
 * uncommitted change and no untracked file, and the branch has no commit that `baseSha` lacks.
 */
function holdsNoWork({ repo, card, config, wt, branch, baseSha }) {
  if (!existsSync(wt) || !onBranch(wt, branch) || isDirty(wt)) return false;
  if (placedLater(wt, cardRows(repo, card), config).length) return false; // a person's ignored files (REQ-RUN-48)
  const tip = exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo).stdout.trim();
  return tip !== '' && exec('git', ['merge-base', '--is-ancestor', tip, baseSha], repo).status === 0;
}

function runLocked({ repo, card, config, baseSha, baseBranch, branch, wt, pr, merge, reserved, log }) {
  const hash = cardHash(card);
  const named = card.heldOut; // the held-out dir the card names itself, before Keel authors one (REQ-RUN-46)
  let kept = keptHead({ repo, card, config, baseSha, branch, wt });
  if (kept?.stale) {
    // Built on an old base, for an older card or ladder, or moved off: its verdict would not hold now (REQ-RUN-25).
    log(`kept head ${kept.row.head} is on an old base, card, or builder tier, or no longer checked out; building again`);
    removeParkedWorktree({ repo, path: wt, branch });
    kept = null;
  }
  const heldDir = join(stateDir(), 'heldout', basename(wt)); // Keel's own per-card held-out dir (REQ-RUN-17, -46)
  // Held-out tests already authored for this card text are reused, so the author's provider is not needed (REQ-RUN-63).
  const reuseHeldOut = heldOutFor(heldDir, card);
  if (!kept) {
    // Before a worktree or any worker call: nothing may use a window kept for the owner (REQ-PLAN-3).
    const author = needsAuthoring(card, config) && !reuseHeldOut ? config.tiers[config.heldOutAuthorTier] : null;
    const blocked = config.tiers.every((t) => reserved.has(t.provider))
      ? 'every tier'
      : author && reserved.has(author.provider)
        ? `the held-out author (tier ${config.heldOutAuthorTier})`
        : null;
    if (blocked) {
      const why = [...reserved].map(([p, w]) => `${p} ${w}`).join('; ');
      log(`${blocked} is on a provider over its plan window: ${why}`);
      return { pass: false, stopped: 'quota', branch, worktree: null, failure: `${blocked} is on a provider over its plan window: ${why}` };
    }
  }
  if (kept) log(`gating the kept head ${kept.row.head} again; it waited for review (tier ${kept.row.tier})`);
  else {
    // A stopped run's kept worktree must not stop a safe retry of the same card (REQ-RUN-48).
    if (existsSync(wt) && replaceableKept({ repo, card, config, branch, wt })) {
      removeParkedWorktree({ repo, path: wt, branch });
      log(`removed kept worktree ${wt} of an earlier blocked run`);
    }
    // A clean worktree with no commit of its own, left by a run that stopped before any change, holds nothing (REQ-RUN-51).
    if (existsSync(wt) && holdsNoWork({ repo, card, config, wt, branch, baseSha })) {
      removeParkedWorktree({ repo, path: wt, branch });
      log(`removed empty worktree ${wt} of an earlier stopped run`);
    }
    if (existsSync(wt)) throw new Error(`worktree exists: ${wt} — inspect it, then: git worktree remove --force ${wt}`);
    freeOrphanBranch({ repo, card, config, branch, wt, baseSha, log });
    git(['worktree', 'add', '--quiet', '-b', branch, wt, baseSha], repo);
  }
  excludeShared(repo, linkedDirs(config));
  linkShared(repo, wt, linkedDirs(config));

  const runId = randomUUID();
  if (needsAuthoring(card, config)) {
    const reuse = reuseHeldOut || (kept && existsSync(heldDir));
    if (reuse) log(`reusing the held-out tests in ${heldDir}, authored for this card text`);
    const error = reuse ? null : authorHeldOut({ repo, card, hash, config, baseSha, runId, heldDir, log });
    if (error) {
      // No build attempt ran: the worktree and branch this run made hold no work, and would block the next run (REQ-RUN-41).
      if (!kept) removeParkedWorktree({ repo, path: wt, branch });
      return {
        pass: false,
        stopped: error.status === 'quota' ? 'quota' : 'held-out-author',
        pendingReview: error.status === 'quota' && Boolean(kept),
        branch,
        worktree: kept ? wt : null,
        failure: error.failure,
      };
    }
    card = { ...card, heldOut: heldDir }; // The card text, and so the builder prompt, never carries this path (REQ-GATE-10).
  }
  const ruleTier = startTier(card, config);
  const learned = learnedStart(readLedger(), resolve(repo), ruleTier, config);
  if (learned.note) log(`start tier ${learned.tier} (${learned.note})`);
  let tier = kept ? kept.row.tier : learned.tier;
  let floor = Math.min(tier, learned.tier);
  if (!kept) {
    const usable = startReserved(config.tiers, tier, ruleTier, reserved, log);
    if (usable === null) {
      // No attempt ran: the worktree and branch hold no work and would block the next run (REQ-PLAN-3, REQ-RUN-41).
      removeParkedWorktree({ repo, path: wt, branch });
      const why = [...reserved].map(([p, w]) => `${p} ${w}`).join('; ');
      return {
        pass: false,
        stopped: 'quota',
        branch,
        worktree: null,
        failure: `every usable tier's provider is over its plan window: ${why}`,
      };
    }
    tier = usable;
    floor = Math.min(floor, usable);
  }
  let failure = null;
  let networkRetries = 0;
  let runCost = 0; // null once any attempt is unpriced (REQ-RUN-16)
  const followUps = []; // found work across all attempts (REQ-RUN-26, -27)
  const approvedEdits = []; // allowEdits the other family approved (REQ-RUN-30)
  // The last CLI session and its tier, continued when the next call is the same CLI (REQ-RUN-33). A resumed run starts
  // from the session that built the kept head, so a failed re-gate goes on in it on the same CLI (REQ-RUN-25).
  let session = kept?.row.session && config.tiers[kept.row.tier] ? { tier: config.tiers[kept.row.tier], id: kept.row.session } : null;
  let heldOutFailed = null; // the held-out tests the last attempt failed on head (REQ-RUN-46)
  let heldOutChecked = false; // one defect check per held-out set (REQ-RUN-46)
  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
    const t = config.tiers[tier];
    log(`attempt ${attempt}: tier ${tier} ${t.provider}/${t.model}/${t.effort}`);
    const row = {
      run: runId,
      card: card.id,
      repo: resolve(repo),
      base: baseSha,
      attempt,
      tier,
      provider: t.provider,
      model: t.model,
      effort: t.effort,
      ruleTier,
      tierLabel: tierLabel(t),
      ruleLabel: tierLabel(config.tiers[ruleTier]),
      cardHash: hash,
      builderHash: hashOf(t),
      gatePass: false,
      head: null,
    };
    let w;
    let receipt = null;
    let commitError = null;
    let blocked = null;
    let configFailure = null;
    let heldOutReplaced = false;
    /** One worker call, continuing the last session when it is the same CLI (REQ-RUN-33). */
    const turn = (text) => {
      const resume = session && sameCli(session.tier, t) ? session.id : null;
      const prompt = resume
        ? resumePrompt(text)
        : buildPrompt(card, config, text, git(['log', '--oneline', `${baseSha}..HEAD`], wt).trim());
      const r = runWorker(t, prompt, wt, config, resume);
      if (resume) row.continued = true;
      session = r.session ? { tier: t, id: r.session } : null;
      if (r.session) row.session = r.session;
      return r;
    };
    try {
      // The first attempt of a resumed run gates the kept head instead of building (REQ-RUN-25).
      w = kept ? { status: 'ok', usage: null, cost: 0, durationMs: 0, output: '' } : turn(failure);
      if (kept) {
        row.resumed = true;
        // The kept head's session stays on its row, so a run that waits for review again still resumes it (REQ-RUN-33).
        if (session) row.session = session.id;
      }
      kept = null;
      blocked = takeBlockedReason(wt);
      addFollowUps(followUps, takeFollowUps(wt));
      // A locked or out-of-scope edit is fixed by the same tier, not escalated: a stronger tier repeats it (REQ-RUN-32).
      if (blocked === null && w.status === 'ok' && !row.resumed) {
        commitError = commitLeftovers(wt, card, attempt, branch);
        const failed = commitError
          ? []
          : staticStage({ repo: wt, base: baseSha, card, config }).filter((r) => !r.pass && CORRECTED.has(r.name));
        if (failed.length) {
          const problems = failed.flatMap((r) => r.problems);
          row.corrective = { rules: [...new Set(problems.map((p) => p.rule))], paths: [...new Set(problems.map((p) => p.path))] };
          log(
            `attempt ${attempt}: ${row.corrective.rules.join(', ')} on ${row.corrective.paths.join(', ')}; one corrective turn on tier ${tier}`,
          );
          w = combine(w, turn(correctiveText(failed, baseSha)));
          blocked = takeBlockedReason(wt);
          addFollowUps(followUps, takeFollowUps(wt));
        }
      }
      if (blocked !== null) {
        w = { ...w, status: 'blocked', output: blocked };
        row.blockedReason = blocked;
        // A block that only asks to edit locked test files goes to the other family, not to a human (REQ-RUN-30).
        const paths = config.approveAllowEdits ? editRequest(blocked, card, config, baseSha, wt) : [];
        const verdict = paths.length
          ? approveEdits({ config: withoutReservedReviewers(config, reserved), builder: t, card, request: blocked, paths, cwd: wt })
          : null;
        if (verdict) {
          Object.assign(row, { reviewCost: verdict.cost, reviewUsage: verdict.usage, reviewUnpriced: Boolean(verdict.unpriced) }); // REQ-LED-13
          if (verdict.approved) {
            // The gate still proves the approved edit (REQ-GATE-44), so it knows which allowEdits were approved.
            card = { ...card, allowEdits: [...card.allowEdits, ...paths], approvedEdits: [...(card.approvedEdits ?? []), ...paths] };
            approvedEdits.push({ paths, by: verdict.by, reason: verdict.reason });
            row.allowEditsApproved = { paths, by: verdict.by, reason: verdict.reason };
            failure = `Keel approved allowEdits for ${paths.join(', ')} (${verdict.by}: ${verdict.reason}). Continue the card; change those tests only as the card requires.`;
            log(`allowEdits approved by ${verdict.by} for ${paths.join(', ')}: ${verdict.reason}`);
            w = { ...w, status: 'approved' };
          } else {
            row.allowEditsDenied = { paths, by: verdict.by, reason: verdict.reason };
            w = { ...w, output: `${blocked}\n\nallowEdits denied by ${verdict.by}: ${verdict.reason}` };
          }
        }
      }
      // A blocked worker stops the run: its edits on the card's branch are committed, never left dirty (REQ-RUN-44).
      if (w.status === 'blocked' && onBranch(wt, branch)) parkLeftovers(wt, card, attempt, branch, log);
      Object.assign(row, { workerStatus: w.status, usage: w.usage, cost: w.cost, durationMs: w.durationMs });
      runCost = runCost !== null && typeof w.cost === 'number' ? runCost + w.cost : null;
      if (blocked === null) {
        commitError =
          commitError ??
          (KEEP_DIRTY.has(w.status) ? commitLeftovers(wt, card, attempt, branch) : parkLeftovers(wt, card, attempt, branch, log));
        // A rejected commit fails the attempt with the hook's words; the staged work stays for the next tier (REQ-RUN-65).
        if (commitError) {
          row.failure = commitError;
          log(`attempt ${attempt}: ${commitError.split('\n')[0]}; the next attempt gets its output`);
        }
        const gateStart = Date.now();
        const gateHead = (flaky = []) => gateWorktree({ wt, baseSha, card, config, t, reserved, log, flaky });
        receipt = commitError ? null : gateHead();
        // A check that failed twice in one gate may still be the machine, not the work: gate the same head once more
        // before a stronger tier is paid to change nothing (REQ-RUN-34, extends REQ-GATE-18).
        const stage = receipt?.results.find((r) => !r.pass);
        if (
          stage &&
          w.status === 'ok' &&
          (Object.hasOwn(config.checks, stage.name) || stage.name === 'regression-on-head') &&
          revParse('HEAD', wt) === receipt.head &&
          !isDirty(wt)
        ) {
          log(`${stage.name} failed on ${receipt.head}; gating the same head again before escalating`);
          row.regated = true;
          receipt = gateHead([stage.name]);
        }
        Object.assign(row, { gatePass: Boolean(receipt?.pass), gateMs: Date.now() - gateStart, head: receipt?.head ?? null });
        // Every stage passed but the reviewer was unavailable: keep this head for the next run (REQ-RUN-24).
        if (
          receipt?.results.every((r) => r.pass || (JUDGED_BY_MODEL.has(r.name) && r.problems.every((p) => p.rule === 'review-unavailable')))
        )
          row.pendingReview = !receipt.pass;
        Object.assign(row, reviewSpend(receipt?.results ?? []));
        const flaky = (receipt?.results ?? []).filter((r) => r.flaky).map((r) => r.name);
        if (flaky.length) {
          row.flaky = flaky;
          log(`flaky (failed once, passed on retry): ${flaky.join(', ')}`);
        }
        configFailure = !['blocked', 'auth'].includes(w.status) ? unseenTestFailure(receipt) : null;
        if (configFailure) row.workerStatus = 'blocked';
      }
      // The same held-out test failing on two builds may be the test's defect: a stronger tier cannot fix it (REQ-RUN-46).
      let failing = heldOutFailing(receipt);
      // The receipt keeps only the private tail. If it has no fail mark, run the same tests in a scratch checkout and
      // parse their complete output; a long trace after the mark must not suppress the defect check (REQ-RUN-46).
      if (!failing && receipt?.results.some((r) => r.name === 'held-out' && r.problems.some((p) => p.rule === 'held-out-fails-on-head')))
        failing = heldOutFailing(receipt, fullHeldOutFailure({ repo, head: receipt.head, card, config }));
      if (failing && heldOutFailed?.some((n) => failing.includes(n)) && !heldOutChecked && config.heldOutAuthorTier !== null) {
        heldOutChecked = true;
        const output = receipt.results.find((r) => r.name === 'held-out').privateOutput;
        heldOutReplaced = checkHeldOut({
          repo,
          card,
          hash,
          config,
          t,
          baseSha,
          runId,
          heldDir,
          named,
          wt,
          head: receipt.head,
          output,
          reserved,
          row,
          log,
        });
        if (heldOutReplaced) {
          card = { ...card, heldOut: heldDir };
          heldOutChecked = false;
        }
      }
      heldOutFailed = heldOutReplaced ? null : failing;
    } finally {
      appendAttempt({ usage: null, durationMs: 0, workerStatus: 'harness-error', ...row }); // Recorded even when the gate throws.
    }
    if (w.status === 'approved') continue; // same tier, now with the approved allowEdits (REQ-RUN-30)
    if (w.status === 'blocked')
      return { pass: false, stopped: 'blocked', branch, worktree: wt, failure: w.output, followUps, approvedEdits };
    if (w.status === 'auth') return { pass: false, stopped: 'auth', branch, worktree: wt, failure: w.output, followUps };
    // A reviewer outage is not the builder's fault: stop rather than escalate (REQ-GATE-21).
    // The test-edit approver (REQ-GATE-44) is a reviewer too: its outage stops the run like the review's (REQ-CLI-10).
    const unavailable = receipt?.results.find(
      (r) => JUDGED_BY_MODEL.has(r.name) && r.problems.some((p) => p.rule === 'review-unavailable'),
    );
    if (unavailable)
      return {
        pass: false,
        stopped: 'review-unavailable',
        pendingReview: Boolean(row.pendingReview),
        branch,
        worktree: wt,
        failure: unavailable.output ?? unavailable.problems.find((p) => p.why)?.why ?? '',
        followUps,
      };
    if (configFailure) return { pass: false, stopped: 'config', branch, worktree: wt, failure: configFailure, followUps, approvedEdits };
    if (w.status === 'ok' && receipt?.pass) {
      // One corrective turn on the review's notes before a bug or feature card is accepted (REQ-RUN-36).
      const lowNotes = receipt.results.find((r) => r.name === 'review')?.notes ?? [];
      if (
        config.fixLowFindings &&
        FIX_KINDS.includes(card.kind) &&
        lowNotes.length &&
        // Only a continued session is cheap: a fresh one would explore the repo again (REQ-RUN-33). A kept head gated
        // without a call has no turn, even with the session that built it (REQ-RUN-36).
        session &&
        !row.resumed &&
        sameCli(session.tier, t) &&
        (config.cardBudgetUsd === null || runSpent(runId) < config.cardBudgetUsd)
      ) {
        const fixed = fixFindings({
          wt,
          card,
          config,
          t,
          attempt,
          branch,
          baseSha,
          receipt,
          notes: lowNotes,
          session,
          row,
          followUps,
          reserved,
          log,
        });
        receipt = fixed.receipt;
        runCost = runCost !== null && typeof fixed.cost === 'number' ? runCost + fixed.cost : null;
      }
      const needsReview =
        touchesProtected(
          changedFiles(baseSha, 'HEAD', wt).map((f) => f.path),
          config,
        ) ||
        card.size === 'L' ||
        card.kind === 'infra';
      log(`gate passed on tier ${tier}; branch ${branch}${needsReview ? ' (human review required)' : ''}`);
      // Non-blocking review notes are found work too (REQ-RUN-27).
      // They have their own cap of MAX_FOLLOWUPS, so builder items cannot crowd them out.
      const notes = receipt.results.find((r) => r.name === 'review')?.notes ?? [];
      const noted = [];
      addFollowUps(
        noted,
        notes.map((n) => ({ kind: 'bug', title: `Review: ${n.text}`.slice(0, 200), detail: `${n.severity} ${n.path}:${n.line}` })),
      );
      for (const n of noted) if (!followUps.some((f) => f.title.toLowerCase() === n.title.toLowerCase())) followUps.push(n);
      const pushed = pr ? pushCertified(wt, branch, receipt) : null;
      // The required keel/gate status goes on the certified SHA before the PR opens, so the PR body tells the truth and a
      // later head cannot merge (REQ-RUN-23).
      const status = pushed?.ok ? postGateStatus(wt, receipt, config) : null;
      if (status) log(status.ok ? `status ${GATE_CONTEXT} success on ${receipt.head}` : `status ${GATE_CONTEXT} not posted: ${status.out}`);
      // A failed post fails a requested merge whatever the policy, so `--merge` exits 1 (REQ-RUN-23).
      let mergeState = !merge
        ? null
        : status && !status.ok
          ? { state: 'failed', reason: `${GATE_CONTEXT} status not posted: ${status.out.slice(-500)}` }
          : mergePolicy({ wt, baseBranch, config, receipt, needsReview });
      const prText = prBody({ card, receipt, tier: { index: tier, ...t }, attempt, cost: runCost });
      const body = prText + autoMergeLine(mergeState);
      const draft = needsReview && mergeState?.state !== 'auto' && !mergeState?.selfMerge;
      const prResult = pushed && (pushed.ok ? openPr(wt, { branch, baseBranch, card, draft, body }) : pushed);
      if (mergeState?.state === 'auto') {
        mergeState = enableAutoMerge(wt, prResult, receipt.head);
        // The body said auto-merge was on before GitHub answered; a refusal corrects it (REQ-MERGE-5).
        if (mergeState.selfMerge) {
          const edit = exec('gh', ['pr', 'edit', prUrl(prResult), '--body', prText + autoMergeLine(mergeState)], wt);
          if (edit.status !== 0) log(`PR body not corrected: ${`${edit.stdout}${edit.stderr}`.trim().slice(-500)}`);
        }
      }
      if (mergeState) log(`auto-merge: ${mergeState.state}${mergeState.reason ? ` (${mergeState.reason})` : ''}`);
      return {
        pass: true,
        tier,
        attempt,
        branch,
        worktree: wt,
        receipt,
        needsReview,
        pr: prResult,
        merge: mergeState,
        status,
        followUps,
        approvedEdits,
      };
    }
    const workerNote = w.status !== 'ok' ? `worker ${w.status}:\n${w.output}\n\n` : '';
    failure = commitError ?? workerNote + (receipt ? failureSummary(receipt, config.failureTailChars) : '');
    // A next tier needs the rejected staged work (REQ-RUN-65). With no attempt left, preserve it as a patch and leave
    // a clean worktree that normal cleanup can reap (REQ-RUN-45).
    if (commitError && attempt === config.maxAttempts) saveAndResetLeftovers(wt, card, attempt, branch, log);
    if (
      touchesProtected(
        changedFiles(baseSha, 'HEAD', wt).map((f) => f.path),
        config,
      )
    )
      floor = Math.max(floor, config.startTier.protected);
    let next = skipReserved(config.tiers, nextTier(config.tiers, tier, floor, w.status, networkRetries), floor, reserved, log);
    // A provider out of quota is not retried; any other failure may retry a usable tier below the reserved ones (REQ-PLAN-8).
    if (next === null && w.status !== 'quota') next = retryReserved(config.tiers, Math.max(floor, ruleTier), reserved, log);
    log(`attempt ${attempt} failed (${w.status === 'ok' ? 'gate' : w.status})`);
    // Unpriced attempts cannot count; the priced spend still stops the card (REQ-RUN-22).
    if (config.cardBudgetUsd !== null) {
      const spent = runSpent(runId);
      if (spent >= config.cardBudgetUsd) {
        if (commitError) saveAndResetLeftovers(wt, card, attempt, branch, log);
        log(`card budget reached: ${usd(spent)} of $${config.cardBudgetUsd}`);
        return { pass: false, stopped: 'budget', branch, worktree: wt, failure, followUps };
      }
    }
    if (heldOutReplaced) {
      // The tests were the defect, not the build: the same tier builds again against the new set (REQ-RUN-46).
      failure = HELD_OUT_REPLACED;
      log(`attempt ${attempt + 1} stays on tier ${tier} with new held-out tests`);
      continue;
    }
    if (next === null) {
      if (commitError) saveAndResetLeftovers(wt, card, attempt, branch, log);
      // A provider out of quota is a provider stop; any other failure with only reserved tiers left is a failure the
      // poll must report, not a provider limit (REQ-RUN-68).
      if (w.status === 'quota') return { pass: false, stopped: 'quota', branch, worktree: wt, failure, followUps };
      const lowest = Math.max(floor, ruleTier);
      const held = config.tiers
        .map((t, i) => ({ i, provider: t.provider }))
        .filter(({ i, provider }) => i >= lowest && reserved.has(provider))
        .map(({ i, provider }) => `tier ${i} (${provider}: ${reserved.get(provider)})`);
      const stages = (receipt?.results ?? []).filter((r) => !r.pass).map((r) => `\`${r.name}\``);
      const what = `failed${stages.length ? ` the gate at ${stages.join(', ')}` : ''}${w.status === 'ok' ? '' : ` (worker ${w.status})`}`;
      const why = `attempt ${attempt} on tier ${tier} ${what}; no tier is left: ${held.join(', ')} ${held.length === 1 ? 'is' : 'are'} held back by ${held.length === 1 ? 'its' : 'their'} plan reserve.`;
      log(why);
      return { pass: false, stopped: 'reserved', branch, worktree: wt, failure: `${why}\n\n${failure}`, followUps };
    }
    networkRetries = next === tier && w.status === 'network' ? networkRetries + 1 : 0;
    tier = next;
  }
  return { pass: false, stopped: 'max-attempts', branch, worktree: wt, failure, followUps };
}
