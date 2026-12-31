import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Environment hygiene for model processes and repo checks (REQ-RUN-12).
 *
 * A worker is a model with shell access: whatever is in its environment is in its reach. The operator's
 * shell legitimately holds API keys (for `keel poll` itself), so anything secret-looking is dropped
 * before a worker or a configured check starts, unless `keel.json` allowlists the exact name.
 */
const SECRET_WORD = /(^|_)(KEY|TOKEN|SECRET|PASSWORD|PASSWD)(_|$)/i;

export function scrubEnv(env, allow = []) {
  const keep = new Set(allow);
  return Object.fromEntries(Object.entries(env).filter(([name]) => keep.has(name) || !SECRET_WORD.test(name)));
}

/**
 * The names Keel reads the Linear personal API key from, in order (REQ-LINEAR-47). The central env file names it
 * `LINEAR_BUILDPROVEN_KEY`; `LINEAR_API_KEY` is the name the pollers' launchd env sets. An empty value counts as unset.
 */
export const LINEAR_KEY_NAMES = ['LINEAR_API_KEY', 'LINEAR_BUILDPROVEN_KEY'];

/** `{ name, value }` for the first set name in LINEAR_KEY_NAMES, else null. Callers log the name, never the value. */
export function linearKey(env) {
  for (const name of LINEAR_KEY_NAMES) if (env[name]) return { name, value: env[name] };
  return null;
}

let emptyGhDir = null;
const madeGhDirs = [];
let cleanupHooksInstalled = false;
const removeGhDirs = () => {
  for (const dir of madeGhDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      // REQ-RUN-40: candidate code can make its temporary config unremovable; cleanup must not change how Keel exits.
      const reason = error instanceof Error ? (error.code ?? error.message) : String(error);
      console.error(`keel: WARN could not remove temporary GH_CONFIG_DIR ${dir}: ${reason}`);
    }
  }
  madeGhDirs.length = 0;
  emptyGhDir = null;
};

/**
 * On SIGINT or SIGTERM, remove the dirs, then end as the signal would have (REQ-RUN-47). Our only listener removes
 * itself and raises the signal again; when another listener owns the signal, it decides whether the process continues.
 */
function onSignal(signal) {
  removeGhDirs();
  if (process.listenerCount(signal) === 1) {
    process.off(signal, onSignal);
    process.kill(process.pid, signal);
  }
}

/**
 * An empty dir for GH_CONFIG_DIR; a new one if candidate code wrote into the last one. A replaced dir is kept until
 * exit, since a candidate process started with it may still run; the 'exit' hook removes every dir made (REQ-RUN-40),
 * and so does a SIGINT or SIGTERM that ends the process (REQ-RUN-47).
 */
function noGhConfig() {
  if (!emptyGhDir || readdirSync(emptyGhDir).length) {
    if (!cleanupHooksInstalled) {
      cleanupHooksInstalled = true;
      process.on('exit', removeGhDirs);
      for (const signal of ['SIGINT', 'SIGTERM']) process.prependListener(signal, onSignal);
    }
    emptyGhDir = mkdtempSync(join(tmpdir(), 'keel-nogh-'));
    madeGhDirs.push(emptyGhDir);
  }
  return emptyGhDir;
}

/** The variable a gate's test runs get the candidate's changed paths in (REQ-GATE-98). */
export const CHANGED_PATHS = 'KEEL_CHANGED_PATHS';

/**
 * The environment of candidate code: workers and every check, test, held-out, and mutation run (REQ-RUN-12). On top of
 * scrubEnv, it hides the owner's GitHub credentials, which live in files, not variables: an empty GH_CONFIG_DIR (gh,
 * and git's `gh auth git-credential` helper, find no login), no system git config (macOS keychain helper), no ssh agent,
 * and no credential prompts. Otherwise candidate code could post the keel/gate status itself (BUI-1151). Names in
 * `allow` keep their real value.
 */
export function candidateEnv(env, allow = []) {
  const out = scrubEnv(env, allow);
  for (const name of SIGN_IN_NAMES) delete out[name]; // REQ-RUN-50: only workerEnv gives a CLI its own, even when allowlisted
  // REQ-GATE-108: only a gate's own test run gets the changed paths (REQ-GATE-98); a value from the shell that started
  // Keel would narrow a check or a full-suite run to a change that is not the candidate's, so it goes, even when allowlisted.
  delete out[CHANGED_PATHS];
  const keep = new Set(allow);
  if (!keep.has('GH_CONFIG_DIR')) out.GH_CONFIG_DIR = noGhConfig();
  if (!keep.has('SSH_AUTH_SOCK')) delete out.SSH_AUTH_SOCK;
  out.GIT_CONFIG_NOSYSTEM = '1';
  out.GIT_TERMINAL_PROMPT = '0';
  return out;
}

/**
 * Each worker CLI's own sign-in variables (REQ-RUN-50). A worker is that provider's own CLI and must sign in with its
 * own credential; over SSH on macOS the login Keychain is locked, so Claude Code signs in only through
 * CLAUDE_CODE_OAUTH_TOKEN. Codex signs in through ~/.codex/auth.json (`codex login status`: "Logged in using ChatGPT"),
 * so it needs none; OPENAI_API_KEY or CODEX_API_KEY would switch it to API billing, so neither is passed.
 */
export const SIGN_IN_ENV = { claude: ['CLAUDE_CODE_OAUTH_TOKEN'], codex: [] };
const SIGN_IN_NAMES = new Set(Object.values(SIGN_IN_ENV).flat());

/** How to sign a family's CLI in where Keel runs (REQ-GATE-53, REQ-RUN-50). */
const SIGN_IN = {
  claude:
    'run `claude auth status` where Keel runs; over SSH on macOS the login Keychain is locked, so set CLAUDE_CODE_OAUTH_TOKEN (made once by `claude setup-token`) in that shell',
  codex: 'run `codex login status` where Keel runs, then `codex login`',
};
export const signInFix = (family) => SIGN_IN[family] ?? 'log its CLI in where Keel runs';

/** The fix to add to a worker's `auth` failure when Keel itself lacks the provider's sign-in variable (REQ-RUN-50). */
export const missingSignIn = (provider, env) => ((SIGN_IN_ENV[provider] ?? []).some((name) => !env[name]) ? signInFix(provider) : null);

/**
 * The environment of one worker CLI (REQ-RUN-12, REQ-RUN-50): the candidate environment plus only that provider's own
 * sign-in variables. Checks, tests, and `exec` workers never get them.
 */
export function workerEnv(provider, env, allow = []) {
  const out = candidateEnv(env, allow);
  for (const name of SIGN_IN_ENV[provider] ?? []) if (env[name] !== undefined) out[name] = env[name];
  return out;
}

/**
 * The names std-env (vitest's reporter choice) reads as a coding agent (REQ-GATE-51). Names only: std-env also matches
 * patterns in PATH, EDITOR, and TERM_PROGRAM, which a command needs and Claude Code and Codex do not set that way.
 */
export const AGENT_ENV = [
  'AI_AGENT',
  'CLAUDECODE',
  'CLAUDE_CODE',
  'REPL_ID',
  'GEMINI_CLI',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'OPENCODE',
  'AUGMENT_AGENT',
  'GOOSE_PROVIDER',
  'JUNIE_DATA',
  'JUNIE_SHIM_PATH',
  'CURSOR_AGENT',
];

/**
 * The environment of a gate check, test, held-out, install, or mutation command (REQ-GATE-51): the candidate
 * environment without the coding-agent variables, so a runner prints the same output whichever program started the
 * gate. Workers keep them (they are the agent). Names in `allow` keep their real value.
 */
export function checkEnv(env, allow = []) {
  const out = candidateEnv(env, allow);
  for (const name of AGENT_ENV) if (!allow.includes(name)) delete out[name];
  return out;
}

/** The worker count a gate's test runs may use (REQ-SLOT-5): its core share in the slot count, `gateCores` else 2. */
export const testWorkers = (config) => Math.max(1, config.gateCores ?? 2);

/**
 * The worker cap a gate's test, test-files, and held-out commands get (REQ-SLOT-5), so a runner that starts one worker
 * per core cannot overload a machine the slot count (REQ-SLOT-1) shares between gates. `KEEL_TEST_WORKERS` is read by
 * the repo's own test config (vitest or jest `maxWorkers`); pytest-xdist reads `PYTEST_XDIST_AUTO_NUM_WORKERS` for
 * `-n auto` and `-n logical` only, never an explicit `-n <count>`. `VITEST_MAX_WORKERS` is not set: vitest applies it
 * after the config, so it would raise a lower `maxWorkers` or undo `fileParallelism: false`.
 */
export function testWorkerEnv(config) {
  const n = String(testWorkers(config));
  return { KEEL_TEST_WORKERS: n, PYTEST_XDIST_AUTO_NUM_WORKERS: n };
}
