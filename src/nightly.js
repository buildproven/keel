import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { loadConfig } from './config.js';
import { cardBase } from './defaults.js';
import { linearKey } from './env.js';
import { suspendedNow } from './awake.js';
import {
  failingTestFiles,
  heldOutTestCommand,
  inconclusive,
  prepareCheckout,
  runChecked,
  sleptTime,
  testFilesAt,
  timeoutDetail,
} from './gate.js';
import { exec, git, revParse, showFile, withTempWorktree } from './git.js';
import { appendJsonl, readJsonl, stateDir } from './ledger.js';
import { linearHttpClient } from './linear-http.js';
import { baseRedCard, baseRedTitle, namesRed } from './poll.js';
import { readReceipts } from './recur.js';
import { OPEN_HOLD_MS, fixedSlots, withGateSlot } from './slots.js';
import { UsageError } from './usage.js';

/** The file of nights, one row each (REQ-SUITE-1), in the state dir. */
export const nightlyFile = () => join(stateDir(), 'nightly.jsonl');

const minutes = (ms) => (ms / 60000).toFixed(1);

/** One spelling of a repo path, so a symlinked temp dir or a relative `--repo` names the same repo as its row. */
const canonical = (p) => (existsSync(p) ? realpathSync(p) : resolve(p));

/** A night that found main red: a result (REQ-SUITE-4's `pass: null` is none) that failed and was not flaky (REQ-SUITE-5). */
const isRed = (n) => n.pass === false && !n.flaky;

/**
 * The hold a red main puts on the repo's build queue (REQ-POLL-4, REQ-SHIP-44), read by `keel poll` and `keel ship`.
 * When the newest `nightly.jsonl` row of `repo` with a result is red and names the issue it filed or commented on
 * (REQ-SUITE-2), returns `{ sha, issue }`: `sha` the first night of that run of red nights, `issue` the newest row's
 * issue. Otherwise (no row, green, flaky, or red with no issue, as when filing failed) returns null. A no-result night
 * (the machine slept, REQ-SUITE-4) says nothing about main, so it is passed over.
 */
export function redMain(repo) {
  const here = canonical(repo);
  const nights = readJsonl(nightlyFile()).filter((n) => typeof n.repo === 'string' && n.pass !== null && canonical(n.repo) === here);
  const last = nights.at(-1);
  if (!last || !isRed(last) || !last.issue) return null;
  let first = nights.length - 1;
  while (first > 0 && isRed(nights[first - 1])) first -= 1;
  return { sha: nights[first].sha, issue: last.issue };
}

/** Why a failed run is no test result (REQ-SUITE-4): a failed install, a timeout, a signal, or exit 126 or 127; else null. */
const noResultWhy = (r, installed, limit) =>
  installed
    ? 'the install of the checkout failed: not a test failure'
    : r.timedOut
      ? timeoutDetail('test', limit, true)
      : r.code === null
        ? `the test command ended on ${r.signal ?? 'a signal'}: not a test result`
        : r.code === 126 || r.code === 127
          ? `the test command exited ${r.code}: it could not run, not a test failure`
          : null;

// `testFilesCommand` for `files`, quoted as the gate quotes them (REQ-GATE-10): the gate's one files-command builder,
// reached through its held-out form with the test files command in place.
const filesRun = (config, files) => heldOutTestCommand({ heldOutFilesCommand: config.testFilesCommand }, files);

/**
 * The red files run alone with `testFilesCommand` on the suite's checkout `dir`, once (REQ-SUITE-5). All pass: the
 * night is flaky (`flaky: files`, no red files). The files the alone run shows failing are the confirmed red files. A
 * run that is no test result, or a failure that names none of them, confirms nothing: the files stay as they are.
 */
function runAlone(ctx, dir, files) {
  const r = runChecked(ctx, 'red test files alone', filesRun(ctx.config, files), dir, {}, { test: true });
  if (r.code === 0) return { files: [], flaky: files };
  if (inconclusive(r)) return {};
  const failed = failingTestFiles(r.out, files, dir);
  return failed.length ? { files: failed, confirmed: true } : {};
}

/**
 * One whole-suite run of `config.testCommand` on a fresh detached checkout of `sha`, prepared as the gate prepares one
 * (REQ-GATE-16), with the environment `keel test` gives (REQ-SLOT-2): the command goes through the gate's `runChecked`,
 * which gives it no KEEL_CHANGED_PATHS (REQ-GATE-108) and runs a failure the machine slept through once more
 * (REQ-GATE-122). The caller holds the gate slot (REQ-GATE-29). Returns `{ pass, files, output, ms }`, plus `slept` (the
 * two suspended times) when the second run failed asleep too: that is no result, so `pass` is null (REQ-SUITE-4). A run
 * that is no test result otherwise (a timeout, exit 126 or 127, a signal, a failed install) is red with no files: the
 * output ends with the line that says why. Red files with `testFilesCommand` set are run alone on the same checkout
 * (REQ-SUITE-5), which adds `flaky` or `confirmed`.
 */
function runSuite(ctx, sha) {
  const { repo, config } = ctx;
  return withTempWorktree(repo, sha, (dir) => {
    const started = Date.now();
    const installed = prepareCheckout(repo, dir, config);
    const r = installed ?? runChecked(ctx, 'test', config.testCommand, dir, {}, { test: true });
    const ms = Date.now() - started;
    if (r.hostSlept) return { pass: null, files: [], output: '', ms, slept: r.hostSlept };
    const pass = !installed && r.code === 0;
    if (pass) return { pass, files: [], output: '', ms };
    const why = noResultWhy(r, installed, config.testTimeoutSec);
    const files = inconclusive(r) || installed ? [] : failingTestFiles(r.out, testFilesAt({ repo, config }, sha), dir);
    const run = { pass, files, output: `${r.out.trimEnd()}${why ? `\n${why}` : ''}`, ms };
    return files.length && config.testFilesCommand ? { ...run, ...runAlone(ctx, dir, files) } : run;
  });
}

/**
 * One bisect step (REQ-SUITE-6): `testFilesCommand` with the red files on a fresh detached checkout of `sha`, prepared
 * as REQ-SUITE-1 prepares one. Returns `{ bad }`, or `{ stopped: <why> }` when the run is no test result. A red file
 * not in that commit cannot be red there, so a commit with none of them is good without a run.
 */
function bisectStep(ctx, sha, files) {
  const { repo, config } = ctx;
  return withTempWorktree(repo, sha, (dir) => {
    const present = files.filter((p) => existsSync(join(dir, p)));
    if (!present.length) return { bad: false };
    const installed = prepareCheckout(repo, dir, config);
    const r = installed ?? runChecked(ctx, `bisect ${sha.slice(0, 7)}`, filesRun(config, present), dir, {}, { test: true });
    if (r.hostSlept)
      return {
        stopped: `the machine slept ${r.hostSlept.map(sleptTime).join(', then ')} during two runs, and both failed: no test result`,
      };
    if (installed || inconclusive(r)) return { stopped: noResultWhy(r, installed, config.testTimeoutSec) };
    return { bad: r.code !== 0 };
  });
}

/**
 * The first first-parent commit in `<green>..<red>` on which the red files fail (REQ-SUITE-6): a binary search over the
 * first-parent list, whose last commit (`red`) is known to fail, so it runs at most `ceil(log2(n))` steps. Returns
 * `{ sha, subject, pr? }`, or `{ stopped: <why> }` when the green end cannot be checked out, is not an ancestor of red,
 * or a step is no test result.
 */
function bisect(ctx, green, red, files) {
  const { repo } = ctx;
  const [g7, r7] = [green.slice(0, 7), red.slice(0, 7)];
  if (exec('git', ['cat-file', '-e', `${green}^{commit}`], repo).status !== 0)
    return { stopped: `${g7} cannot be checked out: this clone does not have that commit` };
  if (exec('git', ['merge-base', '--is-ancestor', green, red], repo).status !== 0)
    return { stopped: `${g7} is not an ancestor of ${r7}: no range to search` };
  const commits = git(['rev-list', '--first-parent', '--reverse', `${green}..${red}`], repo)
    .split('\n')
    .filter(Boolean);
  if (!commits.length) return { stopped: `${r7} was green on an earlier night: no commit in the range` };
  let [lo, hi] = [0, commits.length - 1];
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const step = bisectStep(ctx, commits[mid], files);
    if (step.stopped) return { stopped: `${commits[mid].slice(0, 7)}: ${step.stopped}` };
    if (step.bad) hi = mid;
    else lo = mid + 1;
  }
  const sha = commits[hi];
  const subject = git(['log', '-1', '--format=%s', sha], repo).trim();
  const pr = subject.match(/\(#(\d+)\)$/)?.[1];
  return { sha, subject, ...(pr ? { pr: Number(pr) } : {}) };
}

/** The `nightly.jsonl` fields of a bisect (REQ-SUITE-6): `firstBad`, its subject and PR, or why it stopped. */
const bisectFields = (found) =>
  !found
    ? {}
    : found.stopped
      ? { bisectStopped: found.stopped }
      : { firstBad: found.sha, firstBadSubject: found.subject, ...(found.pr ? { firstBadPr: found.pr } : {}) };

/** The card lines of a bisect (REQ-SUITE-6). */
const bisectLines = (found) =>
  !found
    ? []
    : found.stopped
      ? [`bisect stopped: ${found.stopped}`]
      : [`firstBad: ${found.sha} ${found.subject}`, ...(found.pr ? [`PR: #${found.pr}`] : [])];

const lines = (text) => text.split('\n').filter(Boolean);

/**
 * The commits of `<green>..<red>` and the trees of its first-parent commits (REQ-SUITE-7), or null when the clone does
 * not have the green commit or it is not an ancestor of red: then no gate can be shown to be in the range.
 */
function rangeOf(repo, green, red) {
  if (exec('git', ['cat-file', '-e', `${green}^{commit}`], repo).status !== 0) return null;
  if (exec('git', ['merge-base', '--is-ancestor', green, red], repo).status !== 0) return null;
  const commits = new Set(lines(git(['rev-list', `${green}..${red}`], repo)));
  const trees = new Set(lines(git(['log', '--first-parent', '--format=%T', `${green}..${red}`], repo)));
  return { commits, trees };
}

/** The tree of each head in `heads` this clone has, as a Map; one git process for all of them (REQ-SUITE-7). */
function treesOf(repo, heads) {
  if (!heads.length) return new Map();
  const r = spawnSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    cwd: repo,
    encoding: 'utf8',
    input: heads.map((h) => `${h}^{tree}\n`).join(''),
  });
  if (r.error || r.status !== 0) throw new Error(`git cat-file --batch-check failed: ${(r.stderr ?? r.error?.message ?? '').trim()}`);
  // One line per head: `<tree> tree`, or `<head>^{tree} missing` for a head this clone does not have.
  const out = lines(r.stdout).map((l) => l.split(' '));
  return new Map(heads.flatMap((h, i) => (out[i]?.[1] === 'tree' ? [[h, out[i][0]]] : [])));
}

/**
 * The selection misses of a red night (REQ-SUITE-7): for each passing gate receipt whose head is a commit in
 * `<green>..<red>`, or, merged by squash, has the tree of a first-parent commit there, and each red file, one
 * `{ card, head, mode, file }` when its head test step's scope (REQ-GATE-106) is `affected` without the file, or
 * `runner` (Keel cannot see the runner's run list). A `full` gate, or one with no scope, is never a miss. Oldest gate
 * first; a re-gate of the same card and head counts once. Null when the range cannot be read.
 */
export function selectionMisses(repo, green, red, files, receiptDir = join(stateDir(), 'receipts')) {
  const range = rangeOf(repo, green, red);
  if (!range) return null;
  const scoped = readReceipts(receiptDir)
    .filter((r) => r.pass === true)
    .map((r) => ({ r, scope: r.results.find((x) => x?.scope?.mode)?.scope }))
    .filter(({ scope }) => scope && (scope.mode === 'runner' || (scope.mode === 'affected' && Array.isArray(scope.files))));
  const outside = [...new Set(scoped.map(({ r }) => r.head).filter((h) => !range.commits.has(h)))];
  const trees = treesOf(repo, outside);
  const inRange = (head) => range.commits.has(head) || range.trees.has(trees.get(head));
  const seen = new Set();
  const misses = [];
  for (const { r, scope } of scoped.filter(({ r }) => inRange(r.head)).sort((a, b) => Date.parse(a.r.at) - Date.parse(b.r.at)))
    for (const file of files) {
      if (scope.mode === 'affected' && scope.files.includes(file)) continue;
      const key = `${r.card}\0${r.head}\0${file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      misses.push({ card: r.card, head: r.head, mode: scope.mode, file });
    }
  return misses;
}

/** The card lines of the selection misses (REQ-SUITE-7); none without a miss. */
const missLines = (misses) =>
  misses?.length
    ? ['', 'Scoped gates that skipped it:', ...misses.map((m) => `- ${m.card} ${m.head.slice(0, 7)} ${m.mode}: ${m.file}`)]
    : [];

/** The Linear key and project a red night is filed with, else the names of what is missing (REQ-SUITE-3). */
const filingTarget = (config, env) => {
  const missing = [linearKey(env) ? null : 'LINEAR_API_KEY', config.linearProject ? null : 'linearProject'].filter(Boolean);
  return { missing, project: config.linearProject };
};

/**
 * File the red night (REQ-SUITE-2): one Bug card for the red files in the project, unless an open issue there already
 * names every red file (with none, has the same title); then that issue gets one comment per sha instead. Returns the
 * issue ID. `prior` holds the nights before this one.
 */
async function file({ client, project, night, prior, ms }) {
  const { sha, branch, files, output, found, misses } = night;
  const title = baseRedTitle(files, branch);
  const known = (await client.listIssues(project)).find((i) => namesRed(`${i.title ?? ''}\n${i.description ?? ''}`, files, title));
  if (known) {
    const body = `keel nightly: still red on ${sha.slice(0, 7)} (${minutes(ms)} min)`;
    // A client that can read comments is the truth; any other falls back to the nights this machine recorded.
    const said = client.issueComments
      ? (await client.issueComments(known.id)).some((b) => b.startsWith(`keel nightly: still red on ${sha.slice(0, 7)} `))
      : prior.some((p) => p.sha === sha && p.pass === false && !p.flaky);
    if (!said) await client.comment(known.id, body);
    return { id: known.id, filed: false };
  }
  const green = prior.findLast((p) => p.pass);
  const card = baseRedCard(sha, { files, output, branch, base: sha });
  // The card's first line names the source; here the source is the night, with the range to search.
  const [, ...rest] = card.description.split('\n');
  const description = [
    `Found by keel nightly on ${sha}.`,
    '',
    `Commit range: ${green ? `${green.sha}..${sha}` : 'no green night recorded'}`,
    ...bisectLines(found),
    ...missLines(misses),
    ...rest,
  ].join('\n');
  return { id: await client.createIssue(null, { title: card.title, description, priority: 1 }, project), filed: true };
}

/**
 * `keel nightly` (REQ-SUITE-1..7): the whole `testCommand` on origin's default branch, once a day, because the gates run
 * only the tests a change affects (DESIGN §6.7). Fetches origin, runs the suite on a fresh checkout of that commit,
 * prints one line, runs red files alone (REQ-SUITE-5) and bisects confirmed ones (REQ-SUITE-6), records the night with
 * the scoped gates that skipped a red file (REQ-SUITE-7), and on red files one card (or comments on the open one). Returns the exit code: 0 green or flaky, 1 red, 3 no result (the machine slept through both runs, REQ-SUITE-4); a repo without a `testCommand` at origin is a UsageError. Keel schedules nothing: machine-setup does.
 * `client` and `slotOptions` are injected by tests; `out` takes each printed line, `log` the slot wait.
 */
export async function nightly({
  repo,
  env = process.env,
  client = null,
  out = (line) => process.stdout.write(`${line}\n`),
  log = (m) => process.stderr.write(`keel: ${m}\n`),
  slotOptions = {},
  suspended = suspendedNow, // the watchdogs' suspended ms so far (REQ-GATE-122); a test sets its own
}) {
  const ref = cardBase(repo); // fetches origin's default branch; a failed fetch is a BaseError, never a stale ref (REQ-BASE-3)
  if (ref === 'HEAD') throw new UsageError("nightly needs an origin remote: it runs the suite on origin's default branch");
  const text = showFile(ref, 'keel.json', repo);
  if (text === null) throw new UsageError(`nightly needs a keel.json on ${ref}`);
  if (!JSON.parse(text).testCommand) throw new UsageError(`nightly needs "testCommand" in the keel.json on ${ref}`);
  const config = loadConfig(repo, ref);
  const sha = revParse(ref, repo);
  const branch = ref.replace(/^origin\//, '');
  const slot = {
    dir: join(stateDir(), 'locks'),
    cap: fixedSlots(env),
    log,
    holdMs: OPEN_HOLD_MS,
    ...(config.gateCores ? { coresPerGate: config.gateCores } : {}),
    ...slotOptions,
  };
  const ctx = { repo, config, log, suspended };
  const prior = readJsonl(nightlyFile()).filter((p) => p.repo === resolve(repo));
  const green = prior.findLast((p) => p.pass);
  // One slot holds the suite, the run alone (REQ-SUITE-5), and the bisect (REQ-SUITE-6): together they are one job's load.
  const { run, found } = withGateSlot(slot, () => {
    const suite = runSuite(ctx, sha);
    return { run: suite, found: suite.confirmed && green ? bisect(ctx, green.sha, sha, suite.files) : null };
  });
  // The scoped gates in the range that skipped a red file (REQ-SUITE-7): only for a night REQ-SUITE-2 files.
  const misses = run.pass === false && !run.flaky && run.files.length && green ? selectionMisses(repo, green.sha, sha, run.files) : null;
  const row = {
    repo: resolve(repo),
    sha,
    branch,
    pass: run.pass,
    ms: run.ms,
    files: run.files,
    ...(run.flaky ? { flaky: run.flaky } : {}),
    ...bisectFields(found),
    ...(misses ? { misses } : {}),
    at: new Date().toISOString(),
  };
  // The night's row, with the issue filed or commented on when there is one (REQ-POLL-4, REQ-SHIP-44 read it).
  const record = (issue = null) => appendJsonl(nightlyFile(), { ...row, ...(issue ? { issue } : {}) });
  const state = run.pass ? 'pass' : run.slept ? 'no result' : 'red';
  out(`keel nightly: ${basename(resolve(repo))} ${sha.slice(0, 7)} ${state} in ${minutes(run.ms)} min`);
  if (run.pass) {
    record();
    return 0;
  }
  if (run.slept) {
    record();
    // Both runs failed while the machine slept: the tests' own wall-clock limits ran out, which is no regression (REQ-GATE-122).
    out(
      `keel nightly: not filed: the machine slept ${run.slept.map(sleptTime).join(', then ')} during two runs of the suite, and both failed: no test result; run it again with the machine awake`,
    );
    return 3;
  }
  if (run.flaky) {
    record();
    // The red files all passed alone on the same checkout (REQ-SUITE-5): recorded, never filed; quarantine is another card's work.
    out(`keel nightly: ${basename(resolve(repo))} ${sha.slice(0, 7)} flaky: ${run.flaky.join(', ')}`);
    return 0;
  }
  if (found)
    out(`keel nightly: ${found.stopped ? `bisect stopped: ${found.stopped}` : `firstBad ${found.sha.slice(0, 7)} ${found.subject}`}`);
  const { missing, project } = filingTarget(config, env);
  if (missing.length) {
    record();
    out(`keel nightly: not filed: ${missing.join(' and ')}`);
    return 1;
  }
  let issue = null;
  try {
    issue = await file({
      client: client ?? linearHttpClient(),
      project,
      night: { sha, branch, files: run.files, output: run.output, found, misses },
      prior,
      ms: run.ms,
    });
  } catch (e) {
    out(`keel nightly: filing failed: ${e.message}`);
  }
  // Recorded after the filing so the row names its issue; a failed filing is recorded too, with none (REQ-SUITE-3).
  record(issue?.id);
  if (issue) out(`keel nightly: ${issue.filed ? 'filed' : 'still red, commented on'} ${issue.id}`);
  return 1;
}
