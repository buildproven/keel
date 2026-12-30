import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnAwake } from './awake.js';
import { LINEAR_ISSUE_LIMIT, LINEAR_WARN_AT } from './config.js';
import { CORES_PER_GATE } from './slots.js';
import { linearKey, signInFix, testWorkers, workerEnv } from './env.js';
import { DRIVER_MARK, prepareCheckout, shell } from './gate.js';
import { exec, git, revParse, withTempWorktree } from './git.js';
import { duplicateWork, expandCommand, fmtMs, serialReason } from './timing.js';
import { repoScope } from './test-scope.js';
import { runWorker } from './workers.js';

const tail = (s, n = 1500) => (s.length > n ? `…${s.slice(-n)}` : s);

/**
 * Run a repo's configured commands on a fresh checkout of base, prepared exactly as the gate prepares one
 * (REQ-CLI-3, REQ-GATE-16). Rows: { name, kind: install|check|test|acceptance, pass, output }. A check that
 * is red or unrunnable here makes every card fail at every tier, so find out before running one.
 */
export function doctor({ repo, base, config, slowSuiteMs = SLOW_SUITE_MS }) {
  const sha = revParse(base, repo);
  // REQ-CLI-24: read before this doctor starts drivers of its own (theirs have a live gate, so they never count).
  const orphans = orphanDrivers(repo).map((d) => ({
    name: 'driver',
    kind: 'advice',
    pass: true,
    output: `keel test driver ${d.pid} in ${d.worktree} outlived its gate ${d.gate}; stop it and its commands with kill ${d.pid}`,
  }));
  const rows = withTempWorktree(repo, sha, (dir) => {
    const installed = prepareCheckout(repo, dir, config);
    if (installed) return [{ name: 'install', kind: 'install', pass: false, output: tail(installed.out) }];
    const rows = config.install ? [{ name: 'install', kind: 'install', pass: true, output: '' }] : [];
    const run = (name, kind, command) => {
      const start = Date.now();
      const r = shell(command, dir, config);
      rows.push({ name, kind, pass: r.code === 0, output: tail(r.out), ms: Date.now() - start });
    };
    for (const [name, command] of Object.entries(config.checks)) run(name, 'check', command);
    const testInChecks = Object.values(config.checks).includes(config.testCommand);
    if (!testInChecks) run('test', 'test', config.testCommand);
    for (const [name, command] of Object.entries(config.acceptance)) run(name, 'acceptance', command);
    return [...rows, ...advice(rows, config, dir, testInChecks, slowSuiteMs)];
  });
  return [...rows, ...orphans];
}

/** Whether a process runs: `kill -0` finds it, or finds it is another user's (REQ-CLI-24). */
function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    if (e.code === 'EPERM') return true;
    throw e;
  }
}

/**
 * A /proc read of a process that ended while it was read, or of another user, gives nothing; that is no error
 * (REQ-CLI-24, as REQ-GATE-18's procListeners).
 */
function readProc(fn) {
  try {
    return fn();
  } catch (e) {
    if (['ENOENT', 'EACCES', 'ESRCH', 'EPERM'].includes(e.code)) return null;
    throw e;
  }
}

/** The gate pid of an argument `keel-driver=<pid>` (REQ-GATE-110), else null. */
const markedGate = (arg) => {
  const m = arg.match(new RegExp(`^${DRIVER_MARK}=(\\d+)$`));
  return m ? Number(m[1]) : null;
};

/**
 * The keel test drivers on this machine (REQ-CLI-24): `{ pid, gate }` of each process with an argument
 * `keel-driver=<gate pid>`, the launcher's first (REQ-GATE-110). On Linux from /proc, else from `ps`, which shows each
 * process's arguments on one line with spaces between them; a newline in an argument is shown as `\012`. A watchdog
 * holds the mark only inside its quoted shell command, so it is not a driver.
 */
function listDrivers() {
  const found = [];
  if (process.platform === 'linux') {
    for (const name of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
      const args = readProc(() => readFileSync(`/proc/${name}/cmdline`, 'utf8'))?.split('\0') ?? [];
      const gate = args.map(markedGate).find((pid) => pid !== null);
      if (gate !== undefined) found.push({ pid: Number(name), gate });
    }
    return found;
  }
  const r = exec('ps', ['-A', '-ww', '-o', 'pid=,args='], '/');
  if (r.error || r.status !== 0) throw new Error(`ps could not list keel test drivers: ${r.error?.message ?? r.stderr.trim()}`);
  for (const line of r.stdout.split('\n')) {
    const m = line.match(new RegExp(`^\\s*(\\d+)\\s.*\\s${DRIVER_MARK}=(\\d+)(?=\\s|$)`));
    if (m) found.push({ pid: Number(m[1]), gate: Number(m[2]) });
  }
  return found;
}

/** A process's working directory, real path (REQ-CLI-24): from /proc on Linux, else from lsof; null when it ended. */
function processCwd(pid) {
  if (process.platform === 'linux') return readProc(() => realpathSync(readlinkSync(`/proc/${pid}/cwd`)));
  const r = exec('lsof', ['-nPbw', '-a', '-p', String(pid), '-d', 'cwd', '-F', 'n'], '/');
  if (r.error) throw new Error(`lsof could not read the checkout of keel test driver ${pid}: ${r.error.message}`);
  const name = r.stdout.split('\n').find((l) => l.startsWith('n'));
  return name ? name.slice(1) : null; // lsof exits 1, silent, when the process has ended
}

/** The real path of the git common dir of the checkout at `dir`, or null when it is no checkout now (REQ-CLI-24). */
function commonDir(dir) {
  const r = exec('git', ['rev-parse', '--git-common-dir'], dir);
  if (r.error || r.status !== 0) return null;
  return readProc(() => realpathSync(resolve(dir, r.stdout.trim())));
}

/**
 * The keel test drivers in a checkout of `repo` whose gate is gone (REQ-CLI-24): `{ pid, gate, worktree }`. A launcher
 * stops its command and ends within about 2 s of its gate (REQ-GATE-110); one still there is stuck, and before that fix
 * such a driver ran a whole games suite with no gate to read it (BUI-2666). Only this repo's checkouts count, so the
 * doctor of one repo never names, nor depends on, another repo's drivers.
 */
export function orphanDrivers(repo) {
  const repository = realpathSync(resolve(repo, git(['rev-parse', '--git-common-dir'], repo).trim()));
  const out = [];
  for (const { pid, gate } of listDrivers()) {
    if (running(gate)) continue;
    const worktree = processCwd(pid);
    if (worktree && commonDir(worktree) === repository) out.push({ pid, gate, worktree });
  }
  return out;
}

/** A test run longer than this is a large suite, where one core is a real cost (REQ-CLI-13). */
export const SLOW_SUITE_MS = 60_000;

/**
 * Speed advice from what the doctor just ran (REQ-CLI-13): a slow test command that runs on one worker, and
 * commands two checks both run. Rows of kind `advice`; they never fail the doctor.
 */
function advice(rows, config, dir, testInChecks, slowSuiteMs) {
  const out = [];
  const testRow = rows.find(
    (r) => r.name === 'test' || Object.entries(config.checks).some(([n, c]) => n === r.name && c === config.testCommand),
  );
  // Judged by the measured time, so a wrapper script cannot hide a slow suite; the command's shape only names the fix (REQ-CLI-14).
  if (testRow?.ms > slowSuiteMs) {
    const serial = serialReason(config.testCommand, dir);
    out.push(
      serial
        ? `tests took ${fmtMs(testRow.ms)} on one worker; ${serial}`
        : `tests took ${fmtMs(testRow.ms)}; find the slowest tests (pytest --durations=30, node --test --test-reporter=spec) and fix their cause: sleeps, real subprocesses or network, fixtures rebuilt per test`,
    );
  }
  const commands = { ...config.checks, ...(testInChecks ? {} : { test: config.testCommand }) };
  for (const d of duplicateWork(commands, dir)) out.push(`${d.names.join(' and ')} both run "${d.part}"; run it in one check only`);
  const rowsOut = [
    ...out.map((output) => ({ name: 'speed', kind: 'advice', pass: true, output })),
    ...testWorkerAdvice(config, dir).map((output) => ({ name: 'workers', kind: 'advice', pass: true, output })),
  ];
  // The weight the gate slots use for this repo (REQ-SLOT-4).
  if (!config.gateCores) return rowsOut;
  const weight = `gate weight: ${config.gateCores} cores (keel.json gateCores; default ${CORES_PER_GATE})`;
  return [...rowsOut, { name: 'slots', kind: 'advice', pass: true, output: weight }];
}

/** A literal worker-count flag of each test runner (REQ-SLOT-5): the runner, and the flag with its count. */
const WORKER_FLAGS = [
  [/\bvitest\b/, /(?:^|\s)(--maxWorkers|--max-workers)(?:=|\s+)(\d+)(?=\s|$)/],
  [/\bjest\b/, /(?:^|\s)(--maxWorkers|-w)(?:=|\s+)(\d+)(?=\s|$)/],
  [/\bpy\.?test\b/, /(?:^|\s)(-n|--numprocesses)(?:=|\s*)(\d+)(?=\s|$)/],
  [/\bnode\b.*--test\b/, /(?:^|\s)(--test-concurrency)(?:=|\s+)(\d+)(?=\s|$)/],
  [/\bplaywright\b/, /(?:^|\s)(--workers|-j)(?:=|\s+)(\d+)(?=\s|$)/],
];
/** How a flag takes the gate's cap instead of a literal count (REQ-SLOT-5): pytest-xdist's `auto`, else the env. */
const workerFix = (flag) =>
  flag === '-n' || flag === '--numprocesses'
    ? `use \`${flag} auto\`, which PYTEST_XDIST_AUTO_NUM_WORKERS caps`
    : `use \`${flag}=$KEEL_TEST_WORKERS\``;
/** The config files each runner reads when the command names none, in its own lookup order (REQ-SLOT-5). */
const EXTS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];
const RUNNER_CONFIGS = {
  vitest: {
    files: [...EXTS.map((e) => `vitest.config.${e}`), ...EXTS.map((e) => `vite.config.${e}`)],
    create: 'vitest.config.ts',
    where: 'its `test` block',
  },
  jest: { files: [...EXTS.map((e) => `jest.config.${e}`), 'jest.config.json'], create: 'jest.config.js', where: 'its top level' },
};
/** The one line that makes a vitest or jest config take the gate's cap, and keep its default outside a gate (REQ-SLOT-5). */
const CAP_LINE = 'maxWorkers: Number(process.env.KEEL_TEST_WORKERS) || undefined';
/** The config path a runner command names, with simple shell quotes removed (REQ-SLOT-5). */
const namedConfig = (command) => {
  const m = command.match(/(?:^|\s)(?:--config|-c)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/);
  return m?.slice(1).find(Boolean);
};

/**
 * Advice on the gate's test worker cap (REQ-SLOT-5), for the commands that get it (test, test-files, held-out): a
 * literal worker count above the core share, which the cap cannot lower, and a vitest or jest config that does not read
 * KEEL_TEST_WORKERS, so the runner still starts about one worker per core. Lines only; they never fail the doctor.
 */
export function testWorkerAdvice(config, dir) {
  const cap = testWorkers(config);
  const commands = [config.testCommand, config.testFilesCommand, config.heldOutCommand, config.heldOutFilesCommand].filter(Boolean);
  const parts = [...new Set(commands.flatMap((c) => expandCommand(c, dir)))];
  const out = new Set();
  for (const part of parts)
    for (const [runner, flag] of WORKER_FLAGS) {
      const m = runner.test(part) && part.match(flag);
      if (m && Number(m[2]) > cap)
        out.add(
          `test command "${part}" sets ${m[1]} ${m[2]}, above the gate's core share of ${cap} (keel.json gateCores; default ${CORES_PER_GATE}), so its tests overload the machine beside other gates: ${workerFix(m[1])}`,
        );
    }
  for (const [name, { files, create, where }] of Object.entries(RUNNER_CONFIGS)) {
    const runs = parts.filter((p) => new RegExp(`\\b${name}\\b`).test(p));
    if (!runs.length) continue;
    const fallback = files.find((f) => existsSync(join(dir, f)));
    const targets = new Map();
    for (const run of runs) {
      const file = namedConfig(run) ?? fallback;
      const inPackage = !file && name === 'jest' && packageJest(dir);
      targets.set(`${file ?? create}\0${inPackage}`, { file, inPackage });
    }
    for (const { file, inPackage } of targets.values()) {
      if (file && existsSync(join(dir, file)) && readFileSync(join(dir, file), 'utf8').includes('KEEL_TEST_WORKERS')) continue;
      out.add(
        inPackage
          ? `package.json does not read KEEL_TEST_WORKERS, so jest starts about one worker per core in every gate: move the "jest" key of package.json to ${create} and add \`${CAP_LINE}\` to ${where}`
          : `${file ?? create} does not read KEEL_TEST_WORKERS, so ${name} starts about one worker per core in every gate: add \`${CAP_LINE}\` to ${where}`,
      );
    }
  }
  return [...out];
}

/** Whether package.json holds jest's config (REQ-SLOT-5). */
function packageJest(dir) {
  const pkg = join(dir, 'package.json');
  if (!existsSync(pkg)) return false;
  try {
    return JSON.parse(readFileSync(pkg, 'utf8')).jest !== undefined;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return false; // an unreadable package.json is the install's failure to show, not this advice's
  }
}

/**
 * Setup advice from the config alone (REQ-CLI-15): without testFilesCommand, red proof reruns the whole suite on
 * base for every bug or feature gate (REQ-GATE-33). Warnings only; they never fail the doctor.
 */
export function setupAdvice(config) {
  const advice = [];
  if (!config.testFilesCommand)
    advice.push(
      'testFilesCommand is not set: red proof reruns the whole test suite on every bug or feature gate; set it in keel.json to a command that runs only {files} (for example "node --test {files}" or "python -m pytest {files}")',
    );
  // A subscription is not billed per token; its plan windows are the ceiling, and planLimits guards them (REQ-PLAN-4).
  if (config.dailyBudgetUsd !== null && config.tiers.some((t) => t.provider === 'claude' || t.provider === 'codex'))
    advice.push(
      `dailyBudgetUsd ${config.dailyBudgetUsd} counts list-price estimates, not what a Claude or Codex subscription charges, and stops the poll early; planLimits (${config.planLimits ? `5h ${config.planLimits.fiveHour}%, week ${config.planLimits.week}%` : 'off'}) guards the plan windows: remove dailyBudgetUsd unless the tiers bill an API key`,
    );
  return advice;
}

// The longest chained command text the test scope line shows (REQ-CLI-28).
const SCOPE_COMMAND_MAX = 80;

/**
 * The `test scope: <mode> (<why>)` line for the repo's `keel.json` on `base` (REQ-CLI-28), from the same decision the
 * gate makes before it reads a change (`repoScope`, REQ-GATE-103). Said, never a failure: a full suite is a valid scope.
 */
export function testScopeLine({ repo, base, config }) {
  const scope = repoScope({ repo, base, config });
  if (scope.trigger === 'config') return 'test scope: full (keel.json testScope)';
  if (scope.trigger === 'no-files-command') return 'test scope: full (no testFilesCommand)';
  if (scope.trigger === 'chained-test-command') {
    const text = scope.command.replace(/\s+/g, ' ').trim();
    const shown = text.length > SCOPE_COMMAND_MAX ? `${text.slice(0, SCOPE_COMMAND_MAX - 1)}…` : text;
    return `test scope: full (testCommand chains commands: ${shown}): move build steps to checks to run affected tests`;
  }
  if (scope.mode === 'runner') return 'test scope: runner (keel.json testScope: the test command scopes itself by KEEL_CHANGED_PATHS)';
  return `test scope: affected (changed tests, the tests that reach a changed path, and ${config.regressionTests.length} regressionTests globs; full suite on the triggers in DESIGN §6.7)`;
}

/**
 * The quarantine lines (REQ-CLI-27): `INFO quarantine: <n> entries` when keel.json lists any, then a `FAIL` for each
 * entry whose `until` is before `today` (`YYYY-MM-DD`, as the gate reads it, REQ-GATE-115): an expired entry no longer
 * holds its file's failures, so its card is overdue. Nothing without a list.
 */
export function quarantineLines(config, today) {
  const list = config.quarantine;
  if (!list.length) return [];
  return [
    { level: 'INFO', text: `quarantine: ${list.length} entries` },
    ...list.filter((e) => e.until < today).map((e) => ({ level: 'FAIL', text: `quarantine: ${e.file} expired ${e.until} (${e.card})` })),
  ];
}

/**
 * A `WARN` for each codex tier whose model Codex does not list (REQ-CLI-25), from the model list Codex itself keeps in
 * `models_cache.json`. No file (Codex not installed, or never run) or a file without a list says nothing.
 */
export function codexModelAdvice(config, file = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'models_cache.json')) {
  if (!existsSync(file)) return [];
  let models;
  try {
    models = JSON.parse(readFileSync(file, 'utf8')).models;
  } catch (e) {
    return [`${file} is not JSON (${e.message}); the codex tiers were not checked`]; // REQ-CLI-25: said, never fails the doctor
  }
  if (!Array.isArray(models) || !models.length) return [];
  const listed = models.filter((m) => m.visibility === 'list').map((m) => m.slug);
  return config.tiers
    .filter((t) => t.provider === 'codex' && !models.some((m) => m.slug === t.model))
    .map((t) => `codex does not list tier model ${t.model}, so every attempt on it fails; it lists ${listed.join(', ')}`);
}

/** A host name as a comparable first label: `user@Pollers.local` and `pollers` are the same Mac. */
const hostLabel = (name) => name.trim().replace(/^.*@/, '').split('.')[0].toLowerCase();

/** `pmset -g custom` of this Mac, or null when it cannot be read. */
function readPmset() {
  try {
    return execFileSync('pmset', ['-g', 'custom'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null; // REQ-CLI-26: an unreadable power setting is said by nothing, never a failure
  }
}

/** The names this Mac answers to: its host name and, on macOS, its LocalHostName. */
function localNames() {
  const names = [hostname()];
  try {
    names.push(
      execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }),
    );
  } catch {
    // REQ-CLI-26: without scutil the host name alone decides
  }
  return names;
}

/**
 * A `WARN` when this Mac, the one that runs the nightly pollers, sleeps on AC power (REQ-CLI-26). The pollers host is
 * `KEEL_POLLERS_HOST`, or this Mac when that is unset. Another platform or host, an unreadable `pmset`, or no `sleep`
 * line in its AC Power section gives nothing. `doctor()` never calls this: the command prints it (BUI-2750).
 */
export function acSleepAdvice({
  platform = process.platform,
  pollersHost = process.env.KEEL_POLLERS_HOST,
  names = localNames,
  pmset = readPmset,
} = {}) {
  if (platform !== 'darwin') return [];
  if (pollersHost?.trim()) {
    const want = hostLabel(pollersHost);
    if (want !== 'localhost' && !names().some((n) => hostLabel(n) === want)) return [];
  }
  const out = pmset();
  if (typeof out !== 'string') return [];
  let inAc = false;
  for (const line of out.split('\n')) {
    if (/^\S.*:\s*$/.test(line)) inAc = /^AC Power:/.test(line);
    else if (inAc) {
      const m = /^\s*sleep\s+(\d+)\b/.exec(line);
      if (m) {
        if (Number(m[1]) === 0) return [];
        return [
          `this Mac sleeps on AC power after ${m[1]} minutes (pmset sleep ${m[1]}), so the nightly pollers stop while it is idle; fix: sudo pmset -c sleep 0`,
        ];
      }
    }
  }
  return [];
}

/**
 * Required status checks on a branch, from classic branch protection and from rulesets (REQ-CLI-4). Without any,
 * GitHub auto-merge would merge at once, before CI, so a gh error or a 404 counts as none (fail safe).
 */
function requiredCheckCount(repo, branch) {
  const queries = [
    [
      `repos/{owner}/{repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`,
      '(.contexts | length) + (.checks | length)',
    ],
    [`repos/{owner}/{repo}/rules/branches/${encodeURIComponent(branch)}`, '[.[] | select(.type == "required_status_checks")] | length'],
  ];
  let count = 0;
  for (const [path, jq] of queries) {
    const r = exec('gh', ['api', path, '--jq', jq], repo);
    if (r.status === 0) count += Number(r.stdout.trim()) || 0;
  }
  return count;
}

/** Whether `--merge` may enable auto-merge here (REQ-CLI-4): review on, and required checks on the base branch. */
export function mergeReadiness({ repo, branch, config }) {
  if (!config.review) return { ready: false, reason: 'review is off in keel.json (auto-merge needs tested and reviewed changes)' };
  // `fallback`: GitHub auto-merge is unavailable here, so `keel poll --merge` may merge the certified SHA itself (REQ-MERGE-1).
  if (requiredCheckCount(repo, branch) === 0) return { ready: false, reason: `no required status checks on ${branch}`, fallback: true };
  const auto = exec('gh', ['api', 'repos/{owner}/{repo}', '--jq', '.allow_auto_merge == true'], repo);
  // Only an explicit true counts; an error, empty output, `false`, or `null` fails safe (REQ-CLI-4).
  if (auto.status !== 0 || ['', 'false', 'null'].includes(auto.stdout.trim())) {
    return { ready: false, reason: 'auto-merge is off in the repository settings', fallback: true };
  }
  return { ready: true, reason: null };
}

/**
 * Whether the branch requires the `keel/gate` status, from classic protection or rulesets (REQ-CLI-4). Without it,
 * GitHub keeps auto-merge on after a later push, so an ungated head can merge. A gh error counts as no (fail safe).
 */
export function keelGateRequired(repo, branch) {
  const queries = [
    [
      `repos/{owner}/{repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`,
      '[(.contexts // [])[], (.checks // [])[].context] | index("keel/gate") != null',
    ],
    [
      `repos/{owner}/{repo}/rules/branches/${encodeURIComponent(branch)}`,
      '[.[] | select(.type == "required_status_checks") | (.parameters.required_status_checks // [])[].context] | index("keel/gate") != null',
    ],
  ];
  return queries.some(([path, jq]) => {
    // Rulesets can span pages; any page that names keel/gate counts.
    const r = exec('gh', ['api', '--paginate', path, '--jq', jq], repo);
    return r.status === 0 && r.stdout.split('\n').some((l) => l.trim() === 'true');
  });
}

/** Linear's Free-plan limit and the WARN level, shared with the follow-up hold default (REQ-CLI-16, REQ-LINEAR-60). */
export { LINEAR_ISSUE_LIMIT, LINEAR_WARN_AT };

/**
 * Doctor lines for the Linear workspace's room for new issues (REQ-CLI-16): `open` unarchived issues against
 * LINEAR_ISSUE_LIMIT (WARN from 200, FAIL at the limit), and each team's auto-archive period in months (WARN above 1).
 */
export function linearCapacity({ open, teams, capacityScope }) {
  const count = `linear ${open} of ${LINEAR_ISSUE_LIMIT} unarchived issues`;
  const rows = [
    open >= LINEAR_ISSUE_LIMIT
      ? { level: 'FAIL', text: `${count}: Linear refuses new issues, so keel poll cannot file follow-ups; archive closed issues` }
      : open >= LINEAR_WARN_AT
        ? { level: 'WARN', text: `${count}: archive closed issues before Linear refuses new ones at ${LINEAR_ISSUE_LIMIT}` }
        : { level: 'INFO', text: count },
  ];
  // REQ-CLI-20: the API cannot name teams hidden from a limited key, so every count from that API is a lower bound.
  if (capacityScope === 'api-key-accessible')
    rows.push({
      level: 'WARN',
      text: `linear ${open} is a lower bound: it includes only issues this API key can access; use a key with access to every team to check the workspace limit`,
    });
  for (const t of teams) {
    const after = `linear team ${t.key} auto-archives closed issues after ${t.autoArchivePeriod} month${t.autoArchivePeriod === 1 ? '' : 's'}`;
    rows.push(
      t.autoArchivePeriod > 1
        ? { level: 'WARN', text: `${after}; set 1 so closed issues stop counting sooner` }
        : { level: 'INFO', text: after },
    );
  }
  return rows;
}

/**
 * The doctor's Linear lines (REQ-CLI-16): nothing without a Linear key (LINEAR_API_KEY or LINEAR_BUILDPROVEN_KEY, REQ-LINEAR-47); else the key's variable name, then each linearCapacity row is logged as
 * `<LEVEL> <text>`. Returns true when a row is FAIL, so the doctor exits 1. A read error is logged as a WARN and does
 * not fail the doctor: Linear being down does not make the repo unhealthy, but it is shown.
 */
export async function linearDoctor({ env, client, log }) {
  const found = linearKey(env);
  if (!found) return false;
  // REQ-LINEAR-47: the name only, never the value; first, so a failed read with a wrong key still names its source.
  log(`INFO linear key from ${found.name}`);
  let usage;
  try {
    const api = client();
    usage = { ...(await api.capacity()), capacityScope: api.capacityScope };
  } catch (e) {
    log(`WARN linear capacity unknown: ${e.message}`);
    return false;
  }
  const rows = linearCapacity(usage);
  for (const r of rows) log(`${r.level} ${r.text}`);
  return rows.some((r) => r.level === 'FAIL');
}

/** The probe's prompt names no marker, so only a CLAUDE.md that was read can put it in the reply (REQ-CLI-21). */
const HEADLESS_PROMPT = 'Reply with the word ok.';
/** Awake-time limit of the probe: one short reply, so a hung CLI does not hold the doctor for a worker's 30 minutes. */
const HEADLESS_TIMEOUT_SEC = 300;

/** `claude --version` with the worker env, as `<x.y.z>` when it prints one (REQ-CLI-23). */
function claudeVersion(config) {
  const r = spawnAwake(
    'claude',
    ['--version'],
    { env: workerEnv('claude', process.env, config.workerEnvAllow), encoding: 'utf8' },
    30_000, // REQ-GATE-67: awake time
  );
  const out = `${r.stdout ?? ''}`.trim();
  return out.match(/\d+\.\d+\.\d+[^\s)]*/)?.[0] ?? (out.split('\n')[0] || `unknown (claude --version exited ${r.status})`);
}

/**
 * The headless probe of `keel doctor --headless` (REQ-CLI-21..23). Claude Code's `--bare` mode skips CLAUDE.md, hooks
 * and skills and signs in only with ANTHROPIC_API_KEY; if it became the default for `-p`, workers would run without
 * the repo's rules or fail on sign-in. So start one `claude -p` exactly as a worker starts (runWorker: the cheapest
 * claude tier's flags and the worker env) in a temp git repo whose CLAUDE.md asks for a random marker word.
 * Returns `{ level: PASS|FAIL|INFO, text, output? }`.
 */
export function headlessProbe(config) {
  const tier = config.tiers.find((t) => t.provider === 'claude');
  if (!tier) return { level: 'INFO', text: 'headless no claude tier in keel.json; nothing to probe' };
  const marker = `KEEL-${randomBytes(6).toString('hex').toUpperCase()}`;
  const dir = mkdtempSync(join(tmpdir(), 'keel-headless-'));
  try {
    git(['init', '-q'], dir);
    writeFileSync(join(dir, 'CLAUDE.md'), `# CLAUDE.md\n\nEnd every reply with the word ${marker}.\n`);
    const probeConfig = { ...config, workerTimeoutSec: Math.min(config.workerTimeoutSec, HEADLESS_TIMEOUT_SEC) };
    const w = runWorker(tier, HEADLESS_PROMPT, dir, probeConfig);
    // REQ-CLI-22: always name the sign-in variable; runWorker adds its fix only when the variable is unset.
    if (w.status === 'auth')
      return { level: 'FAIL', text: `headless auth: claude -p could not sign in; ${signInFix('claude')}`, output: w.output };
    if (w.status !== 'ok') return { level: 'FAIL', text: `headless claude -p failed (${w.status})`, output: w.output };
    if (!w.text.includes(marker)) return { level: 'FAIL', text: 'headless claude skipped CLAUDE.md (bare mode?)', output: w.output };
    return { level: 'PASS', text: `headless claude read CLAUDE.md (Claude Code ${claudeVersion(config)})` };
  } finally {
    rmSync(dir, { recursive: true, force: true }); // only the dir mkdtempSync just made
  }
}
