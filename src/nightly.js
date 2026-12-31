import { basename, join, resolve } from 'node:path';
import { loadConfig } from './config.js';
import { cardBase } from './defaults.js';
import { linearKey } from './env.js';
import { suspendedNow } from './awake.js';
import { failingTestFiles, inconclusive, prepareCheckout, runChecked, sleptTime, testFilesAt, timeoutDetail } from './gate.js';
import { revParse, showFile, withTempWorktree } from './git.js';
import { appendJsonl, readJsonl, stateDir } from './ledger.js';
import { linearHttpClient } from './linear-http.js';
import { baseRedCard, baseRedTitle, namesRed } from './poll.js';
import { OPEN_HOLD_MS, fixedSlots, withGateSlot } from './slots.js';
import { UsageError } from './usage.js';

/** The file of nights, one row each (REQ-SUITE-1), in the state dir. */
export const nightlyFile = () => join(stateDir(), 'nightly.jsonl');

const minutes = (ms) => (ms / 60000).toFixed(1);

/**
 * One whole-suite run of `config.testCommand` on a fresh detached checkout of `sha`, prepared as the gate prepares one
 * (REQ-GATE-16), while holding a gate slot (REQ-GATE-29) and with the environment `keel test` gives (REQ-SLOT-2): the
 * command goes through the gate's `runChecked`, which gives it no KEEL_CHANGED_PATHS (REQ-GATE-108) and runs a failure
 * the machine slept through once more (REQ-GATE-122). Returns `{ pass, files, output, ms }`, plus `slept` (the two
 * suspended times) when the second run failed asleep too: that is no result, so `pass` is null (REQ-SUITE-4). A run that
 * is no test result otherwise (a timeout, exit 126 or 127, a signal, a failed install) is red with no files: the output
 * ends with the line that says why.
 */
function runSuite({ repo, sha, config, slot, log, suspended }) {
  const limit = config.testTimeoutSec;
  return withGateSlot(slot, () =>
    withTempWorktree(repo, sha, (dir) => {
      const started = Date.now();
      const installed = prepareCheckout(repo, dir, config);
      const r = installed ?? runChecked({ config, log, suspended }, 'test', config.testCommand, dir, {}, { test: true });
      const ms = Date.now() - started;
      if (r.hostSlept) return { pass: null, files: [], output: '', ms, slept: r.hostSlept };
      const pass = !installed && r.code === 0;
      if (pass) return { pass, files: [], output: '', ms };
      const why = installed
        ? 'the install of the checkout failed: not a test failure'
        : r.timedOut
          ? timeoutDetail('test', limit, true)
          : r.code === null
            ? `the test command ended on ${r.signal ?? 'a signal'}: not a test result`
            : r.code === 126 || r.code === 127
              ? `the test command exited ${r.code}: it could not run, not a test failure`
              : null;
      const files = inconclusive(r) || installed ? [] : failingTestFiles(r.out, testFilesAt({ repo, config }, sha), dir);
      return { pass, files, output: `${r.out.trimEnd()}${why ? `\n${why}` : ''}`, ms };
    }),
  );
}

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
  const { sha, branch, files, output } = night;
  const title = baseRedTitle(files, branch);
  const known = (await client.listIssues(project)).find((i) => namesRed(`${i.title ?? ''}\n${i.description ?? ''}`, files, title));
  if (known) {
    const body = `keel nightly: still red on ${sha.slice(0, 7)} (${minutes(ms)} min)`;
    // A client that can read comments is the truth; any other falls back to the nights this machine recorded.
    const said = client.issueComments
      ? (await client.issueComments(known.id)).some((b) => b.startsWith(`keel nightly: still red on ${sha.slice(0, 7)} `))
      : prior.some((p) => p.sha === sha && p.pass === false);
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
    ...rest,
  ].join('\n');
  return { id: await client.createIssue(null, { title: card.title, description, priority: 1 }, project), filed: true };
}

/**
 * `keel nightly` (REQ-SUITE-1..4): the whole `testCommand` on origin's default branch, once a day, because the gates run
 * only the tests a change affects (DESIGN §6.7). Fetches origin, runs the suite on a fresh checkout of that commit,
 * prints one line, records the night, and on red files one card (or comments on the open one). Returns the exit code:
 * 0 green, 1 red, 3 no result (the machine slept through both runs, REQ-SUITE-4); a repo without a `testCommand` at origin is a UsageError. Keel schedules nothing: machine-setup does.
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
  const run = runSuite({ repo, sha, config, slot, log, suspended });
  const prior = readJsonl(nightlyFile()).filter((p) => p.repo === resolve(repo));
  appendJsonl(nightlyFile(), {
    repo: resolve(repo),
    sha,
    branch,
    pass: run.pass,
    ms: run.ms,
    files: run.files,
    at: new Date().toISOString(),
  });
  const state = run.pass ? 'pass' : run.slept ? 'no result' : 'red';
  out(`keel nightly: ${basename(resolve(repo))} ${sha.slice(0, 7)} ${state} in ${minutes(run.ms)} min`);
  if (run.pass) return 0;
  if (run.slept) {
    // Both runs failed while the machine slept: the tests' own wall-clock limits ran out, which is no regression (REQ-GATE-122).
    out(
      `keel nightly: not filed: the machine slept ${run.slept.map(sleptTime).join(', then ')} during two runs of the suite, and both failed: no test result; run it again with the machine awake`,
    );
    return 3;
  }
  const { missing, project } = filingTarget(config, env);
  if (missing.length) {
    out(`keel nightly: not filed: ${missing.join(' and ')}`);
    return 1;
  }
  try {
    const issue = await file({
      client: client ?? linearHttpClient(),
      project,
      night: { sha, branch, files: run.files, output: run.output },
      prior,
      ms: run.ms,
    });
    out(`keel nightly: ${issue.filed ? 'filed' : 'still red, commented on'} ${issue.id}`);
  } catch (e) {
    out(`keel nightly: filing failed: ${e.message}`);
  }
  return 1;
}
