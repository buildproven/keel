import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { git, headHasCommit, showFile } from './git.js';
import { globMatches } from './glob.js';
import { UsageError } from './usage.js';

export const KINDS = ['bug', 'feature', 'refactor', 'ui', 'infra', 'chore'];
const SIZES = ['S', 'M', 'L'];
const FIELDS = ['kind', 'size', 'paths', 'heldOut', 'allowEdits', 'approvedEdits', 'acceptance', 'testScope'];
// The test scopes keel.json may set (REQ-CFG-3); a card may only widen the scope to `full` (REQ-GATE-103).
const TEST_SCOPES = ['affected', 'runner', 'full'];
const NAME = /^[A-Za-z0-9_-]+$/;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const table = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const PROVIDERS = ['claude', 'codex', 'exec'];

/** A card that cannot be read or parsed: the CLI prints it as one `keel:` line and exits 2, no stack trace (REQ-CARD-2). */
export class CardError extends UsageError {}

/** Review finding severities, most severe first (REQ-GATE-21). */
export const SEVERITIES = ['critical', 'high', 'medium', 'low'];

/**
 * Linear's Free plan allows 250 issues; archived issues do not count, and at the limit no issue can be created
 * (linear.app/pricing, read 2026-12-06; REQ-CLI-16). `keel doctor` warns from LINEAR_WARN_AT, and `keel poll` holds
 * follow-ups there by default (REQ-LINEAR-60), so both agree. Defined here, not in doctor.js, which imports gate.js:
 * config.js stays free of that import cycle.
 */
export const LINEAR_ISSUE_LIMIT = 250;
export const LINEAR_WARN_AT = LINEAR_ISSUE_LIMIT - 50;

// Committed placeholder env files hold no values: the default `**/.env*` protected glob skips them (REQ-RUN-95). No
// other default glob can match them, since a wildcard never matches a leading dot (glob.js).
const PLACEHOLDER_ENV = new Set(['.env.example', '.env.sample', '.env.template']);

/** True when a path counts as `protected` (REQ-RUN-4, REQ-RUN-95, REQ-RUN-96); a card path glob is read up to its first `*`. */
export function isProtected(path, config) {
  if (config.protectedDefault && PLACEHOLDER_ENV.has(basename(path))) return false;
  return config.protected.some((g) => globMatches(path.replace(/\*.*$/, 'x'), g));
}

/** Models that left the default ladder, at the list price their ledger rows were spent at (REQ-LED-12). */
export const RETIRED_TIERS = [
  { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', priceInPerM: 2, priceCachedPerM: 0.1, priceOutPerM: 10 },
  { provider: 'claude', model: 'claude-opus-5-5', effort: 'high', priceInPerM: 4, priceCachedPerM: 0.2, priceOutPerM: 20 },
  { provider: 'codex', model: 'gpt-5.6-sol', effort: 'high', priceInPerM: 4, priceCachedPerM: 0.4, priceOutPerM: 20 },
];

export const DEFAULTS = {
  // No default checks/testCommand (REQ-CFG-1): the gate is language-free (REQ-PROJ-1) and must not
  // guess a project's toolchain. Run `keel init` to propose them, or set them in keel.json yourself.
  checks: null,
  testCommand: null,
  // The test command for given files, `{files}` standing for them (REQ-GATE-33); null runs the whole suite.
  testFilesCommand: null,
  heldOutCommand: null,
  // Which tests a gate runs (REQ-CFG-3, REQ-GATE-103): null or "affected" runs the tests the change reaches, "runner"
  // leaves the choice to the repo's runner, "full" runs the whole suite every time.
  testScope: null,
  // Test files every affected run adds, read on head (REQ-CFG-3, REQ-GATE-104).
  regressionTests: [],
  // A change to one of these runs the full suite (REQ-CFG-3, REQ-GATE-103): dependency manifests, lockfiles, and runtime
  // pins. Unlike verificationPaths they are not locked; they only widen the test scope.
  fullSuitePaths: [
    '**/package.json',
    '**/package-lock.json',
    '**/npm-shrinkwrap.json',
    '**/pnpm-lock.yaml',
    '**/pnpm-workspace.yaml',
    '**/yarn.lock',
    '**/bun.lockb',
    '**/bun.lock',
    '**/pyproject.toml',
    '**/uv.lock',
    '**/poetry.lock',
    '**/requirements*.txt',
    '**/Pipfile.lock',
    '.nvmrc',
    '.node-version',
    '.tool-versions',
  ],
  // More changed paths than this runs the full suite (REQ-CFG-3, REQ-GATE-103); [no standard]: no source gives a number.
  fullSuiteOverFiles: 50,
  // Known flaky test files, each with the card that owns it and the last day it holds (REQ-GATE-115): a head test step
  // that fails twice only in live entries passes marked `quarantined`. Read from base; it never changes which tests run.
  quarantine: [],
  // Test-file globs across common languages (REQ-PROJ-3): JS/TS, Python, Go, Rust, Ruby, Java/Kotlin, C#, PHP.
  testGlobs: [
    'test/**',
    'tests/**',
    'spec/**',
    '**/__tests__/**',
    '**/*.test.*',
    '**/*.spec.*',
    '**/*_test.go',
    '**/*_test.py',
    '**/test_*.py',
    '**/*_spec.rb',
    '**/*Test.java',
    '**/*Tests.java',
    '**/*Test.kt',
    '**/*Test.cs',
  ],
  // Files that define what "passing" means. Changing one needs `allowEdits` in the card (REQ-GATE-4).
  // pyproject.toml is handled separately (REQ-PROJ-4): only its tool sections are locked, so dependency
  // edits stay free — see the pyprojectToolSectionsChanged check in gate.js.
  verificationPaths: [
    'keel.json',
    '**/.gitattributes',
    '.github/**',
    '**/vitest.config.*',
    '**/jest.config.*',
    '**/playwright.config.*',
    '**/.mocharc*',
    '**/pytest.ini',
    '**/.pytest.ini',
    '**/conftest.py',
    '**/tox.ini',
    '**/setup.cfg',
    '**/tsconfig*.json',
    '**/eslint.config.*',
    '**/.eslintrc*',
    '**/.eslintignore',
    '**/.prettierrc*',
    '**/.prettierignore',
    '**/prettier.config.*',
    '**/vite.config.*',
    '**/vitest.workspace.*',
    '**/.npmrc',
    '**/.yarnrc*',
    '**/Makefile',
    '**/makefile',
    '**/GNUmakefile',
    '**/justfile',
    '**/Taskfile.*',
    '**/taskfile.*',
    '**/noxfile.py',
    '**/ruff.toml',
    '**/.ruff.toml',
    '**/mypy.ini',
    '**/.golangci.*',
    '**/rubocop.yml',
    '**/.rubocop.yml',
    '**/.rspec',
    '**/*.csproj',
    '**/phpunit.xml*',
    '**/*.tf',
    '**/*.tfvars',
  ],
  protected: ['.github/**', '**/auth/**', '**/payments/**', '**/migrations/**', 'infra/**', '**/*.tf', '**/.env*'],
  bypassAllow: [],
  heldOutRequired: ['M', 'L'],
  // Tier that writes held-out tests for a card that needs them and names none (REQ-RUN-17); best a different provider.
  heldOutAuthorTier: null,
  shareDirs: ['node_modules', '.venv'],
  workerEnvAllow: [],
  acceptance: {},
  install: null,
  // Build outputs the merge train rebuilds when they conflict: path to the command that builds them (REQ-SHIP-30).
  generated: {},
  // Optional mutation-test command, run on the changed source files of bug/feature cards (REQ-GATE-20).
  mutation: null,
  // Cross-model review stage, on by default (REQ-GATE-21): it finds what tests miss.
  review: true,
  // Lowest finding severity that blocks (REQ-GATE-21).
  reviewBlock: 'medium',
  reviewFallback: true,
  // One corrective turn on non-blocking review notes before a bug or feature card is accepted (REQ-RUN-36); off by
  // default, a repo turns it on (REQ-RUN-101).
  fixLowFindings: false,
  approveAllowEdits: true, // the other family may approve a builder's allowEdits request on test files (REQ-RUN-30) // another family reviews when the reviewer is out (REQ-GATE-22)
  // Token budget per provider family and window length in hours; a nearly used window goes to the fallback (REQ-GATE-24).
  reviewWindows: {},
  // A re-gate of a small doc-only change runs the reviewer at this effort; null turns it off (REQ-GATE-25).
  lightReview: { maxLines: 20, effort: 'low' },
  // Production smoke command run by the post-deploy workflow with KEEL_DEPLOY_URL (REQ-PROJ-7).
  smoke: null,
  linearProject: null,
  // Estimated list-price dollars: a ceiling for API-key billing, not for a subscription (REQ-LINEAR-9).
  dailyBudgetUsd: null,
  // Plan window percents at which `keel poll` stops using a subscription provider; null turns it off (REQ-PLAN-2).
  planLimits: { fiveHour: 90, week: 95 },
  // Providers on a small plan (a $20 Codex plan): a tier on one is never a learned start, and it is reserved at the lower
  // lastResortLimits (REQ-PLAN-7). Only an escalation after the other tiers failed, or a risky review, reaches it.
  lastResort: ['codex'],
  lastResortLimits: { fiveHour: 50, week: 50 },
  // Whether a last-resort provider may review or write held-out tests (REQ-GATE-56, REQ-RUN-64). Off: review and
  // held-out authoring stay on the other tiers, and a last-resort provider is reached only by a build escalation.
  // KEEL_LAST_RESORT_REVIEW=0 turns it off for every repo on a machine whose owner chose so.
  lastResortReview: true,
  // The last-resort family reviews a diff with a file under riskPaths (substring, case-insensitive) or more than maxLines
  // added plus deleted lines. Every other diff is reviewed by a fresh session of the strongest other tier (REQ-GATE-55).
  routineReview: {
    maxLines: 150,
    riskPaths: ['auth', 'payment', 'billing', 'stripe', 'secret', 'migration', '.github/', 'keel.json', 'security'],
  },
  // Found-work issues `keel poll` may file per repo per UTC day (REQ-LINEAR-22); 0 turns filing off.
  followUpsPerDay: 20,
  // Most Keel-filed follow-ups a project may hold unbuilt (Backlog or Todo) before filing waits (REQ-LINEAR-42); 0 = no limit.
  followUpOpenMax: 8,
  // Unarchived Linear issues in the workspace at which `keel poll` stops filing found work (REQ-LINEAR-37); 0 = off. The
  // `keel doctor` WARN level, 50 below Linear's limit (REQ-LINEAR-60); `followUpOpenMax` paces the backlog per project.
  followUpHoldAt: LINEAR_WARN_AT,
  // Days with no activity after which `keel poll` cancels an open issue (REQ-LINEAR-57); 0 = off.
  staleDays: 14,
  // Days with no activity after which `keel poll` cancels an unbuilt `Review:` or `Audit #` follow-up (REQ-LINEAR-57); 0 = off.
  followUpStaleDays: 7,
  // Linear projects whose issues `keel poll` never cancels as stale (REQ-LINEAR-57).
  staleSkipProjects: [],
  // One read-only refine turn before `keel poll` builds an unclear or too-big issue (REQ-LINEAR-32).
  refineIssues: true,
  // How long `keel poll --merge` waits for every check on a certified SHA before it gives up a self-merge (REQ-MERGE-4).
  selfMergeTimeoutMinutes: 30,
  // Stop a card once its priced cost reaches this many dollars (REQ-RUN-22); default none.
  cardBudgetUsd: null,
  // Start one tier up when the ledger shows the cheap first try does not pay (REQ-RUN-21).
  learnStart: true,
  // Days a parked worktree with only Keel's own commits is kept after its card's last activity (REQ-CLEAN-3).
  worktreeKeepDays: 7,
  // No low-effort Sonnet tier (REQ-RUN-35): it cost what Sonnet high costs per attempt and passed first less often.
  // List prices in USD per million tokens (REQ-LED-12), read 2027-01-01 from
  // https://platform.claude.com/docs/en/about-claude/pricing (Opus 5.6 $4 in / $0.20 cache hit / $20 out;
  // Sonnet 5.6 $2 / $0.10 / $10, the prices of 5.5) and, read 2026-12-29, https://developers.openai.com/api/docs/pricing (gpt-6.2-sol
  // standard, up to 272K input: $2 / $0.10 cached / $10). They price usage only where the CLI reports no cost (Codex);
  // Claude's own total_cost_usd wins. gpt-6.2-sol is what https://learn.chatgpt.com/docs/models names for gpt-5.6-sol,
  // which Codex stopped serving to ChatGPT sign-ins in December 2026.
  tiers: [
    { provider: 'claude', model: 'claude-sonnet-5-6', effort: 'high', priceInPerM: 2, priceCachedPerM: 0.1, priceOutPerM: 10 },
    { provider: 'claude', model: 'claude-opus-5-6', effort: 'high', priceInPerM: 4, priceCachedPerM: 0.2, priceOutPerM: 20 },
    { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', priceInPerM: 2, priceCachedPerM: 0.1, priceOutPerM: 10 },
  ],
  startTier: { L: 1, protected: 0 },
  maxAttempts: 4,
  // Cores one gate of this repo uses (REQ-SLOT-4); null keeps the default of 2.
  gateCores: null,
  // Awake-time limit of the test command (REQ-GATE-75); every other gate command keeps 900 s (REQ-GATE-67).
  testTimeoutSec: 900,
  workerTimeoutSec: 1800,
  failureTailChars: 4000,
  claudePermissionMode: 'auto',
  // Trim worker context: no MCP servers, no skill listing, and only the tools a worker uses (REQ-RUN-8, REQ-RUN-105).
  workerArgs: {
    claude: ['--strict-mcp-config', '--disable-slash-commands', '--tools', 'Bash,Read,Edit,Write,WebFetch,WebSearch'],
    codex: [],
  },
};

/** Shared dependency dirs to symlink into checkouts; none when `install` builds each checkout itself (REQ-GATE-16). */
export const linkedDirs = (config) => (config.install ? [] : config.shareDirs);

const QUARANTINE_KEYS = ['file', 'card', 'until'];
const ISSUE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
/** A real calendar day written `YYYY-MM-DD` (REQ-GATE-115): `2026-02-30` is no day, so it is no `until`. */
function isDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}
const repoRelative = (p) => typeof p === 'string' && !p.includes('\\') && !p.split('/').some((seg) => ['', '.', '..'].includes(seg));

/** The `quarantine` list (REQ-GATE-115): each entry `{ file, card, until }`, a bad one named by its index and field. */
function validateQuarantine(list, testGlobs, bad) {
  if (!Array.isArray(list)) bad('"quarantine" must be a list of { file, card, until }');
  list.forEach((e, i) => {
    const at = `quarantine[${i}]`;
    if (!table(e)) bad(`${at} must be { file, card, until }`);
    const extra = Object.keys(e).filter((k) => !QUARANTINE_KEYS.includes(k));
    if (extra.length) bad(`${at}: unknown keys: ${extra.join(', ')}`);
    if (!repoRelative(e.file) || !testGlobs.some((g) => globMatches(e.file, g)))
      bad(`${at} "file" must be a repo-relative test path (one testGlobs matches), as git prints it`);
    if (!(typeof e.card === 'string' && ISSUE.test(e.card))) bad(`${at} "card" must be an issue ID such as BUI-123`);
    if (!isDay(e.until)) bad(`${at} "until" must be a day written YYYY-MM-DD`);
  });
}

function validate(c) {
  const bad = (msg) => {
    throw new Error(`keel.json: ${msg}`);
  };
  if (!c.checks || !c.testCommand)
    bad('"checks" and "testCommand" are not set. Run `keel init` to detect the project, or set them yourself in keel.json.');
  if (!table(c.checks)) bad('"checks" must be a table of name to command');
  const values = Object.values(c.checks);
  if (!values.length || !values.every((v) => typeof v === 'string' && v)) bad('"checks" needs at least one non-empty command');
  if (typeof c.testCommand !== 'string' || !c.testCommand) bad('"testCommand" must be a non-empty command');
  if (typeof c.heldOutCommand !== 'string' || !c.heldOutCommand) bad('"heldOutCommand" must be a non-empty command');
  if (c.testFilesCommand !== null && !(typeof c.testFilesCommand === 'string' && c.testFilesCommand.includes('{files}')))
    bad('"testFilesCommand" must be null or a command with a {files} placeholder');
  const tierOk = (t) =>
    PROVIDERS.includes(t?.provider) &&
    (t.provider === 'exec' ? Array.isArray(t.command) : typeof t.model === 'string' && typeof t.effort === 'string');
  if (!Array.isArray(c.tiers) || !c.tiers.length || !c.tiers.every(tierOk)) bad('"tiers" needs ≥ 1 tier with a provider');
  if (!Number.isInteger(c.maxAttempts) || c.maxAttempts < 1) bad('"maxAttempts" must be an integer ≥ 1');
  if (c.gateCores !== null && !(Number.isInteger(c.gateCores) && c.gateCores >= 1)) bad('"gateCores" must be null or an integer ≥ 1');
  if (
    c.heldOutAuthorTier !== null &&
    !(Number.isInteger(c.heldOutAuthorTier) && c.heldOutAuthorTier >= 0 && c.heldOutAuthorTier < c.tiers.length)
  )
    bad('"heldOutAuthorTier" must be a tier index');
  for (const t of c.tiers)
    for (const k of ['priceInPerM', 'priceOutPerM', 'priceCachedPerM'])
      if (t[k] !== undefined && !(typeof t[k] === 'number' && t[k] >= 0)) bad(`tier ${k} must be a non-negative number`);
  if (!table(c.startTier)) bad('"startTier" must be a table of L and protected to a tier index');
  const extraStart = Object.keys(c.startTier).filter((k) => !own(DEFAULTS.startTier, k));
  if (extraStart.length) bad(`startTier: unknown keys: ${extraStart.join(', ')}`);
  for (const [k, v] of Object.entries(c.startTier))
    if (!Number.isInteger(v) || v < 0 || v >= c.tiers.length) bad(`startTier.${k} is not a tier index`);
  if (c.testScope !== null && !TEST_SCOPES.includes(c.testScope)) bad(`"testScope" must be null or one of ${TEST_SCOPES.join(', ')}`);
  if (!Number.isInteger(c.fullSuiteOverFiles) || c.fullSuiteOverFiles < 1) bad('"fullSuiteOverFiles" must be an integer ≥ 1');
  const lists = ['testGlobs', 'verificationPaths', 'heldOutRequired', 'protected', 'bypassAllow', 'shareDirs', 'workerEnvAllow'];
  for (const k of [...lists, 'regressionTests', 'fullSuitePaths'])
    if (!Array.isArray(c[k]) || !c[k].every((v) => typeof v === 'string')) bad(`"${k}" must be an array of strings`);
  if (!c.heldOutRequired.every((v) => SIZES.includes(v))) bad('"heldOutRequired" entries must be S, M, or L');
  if (!Number.isInteger(c.workerTimeoutSec) || c.workerTimeoutSec < 1) bad('"workerTimeoutSec" must be an integer ≥ 1');
  if (!Number.isInteger(c.testTimeoutSec) || c.testTimeoutSec < 1) bad('"testTimeoutSec" must be an integer ≥ 1');
  if (!Number.isInteger(c.failureTailChars) || c.failureTailChars < 0) bad('"failureTailChars" must be an integer ≥ 0');
  if (!table(c.workerArgs) || !Object.values(c.workerArgs).every((a) => Array.isArray(a) && a.every((v) => typeof v === 'string')))
    bad('"workerArgs" must be a table of provider to an array of strings');
  if (typeof c.claudePermissionMode !== 'string' || !c.claudePermissionMode) bad('"claudePermissionMode" must be a non-empty string');
  if (c.install !== null && !(typeof c.install === 'string' && c.install.trim())) bad('"install" must be a non-empty command string');
  if (!table(c.generated) || !Object.values(c.generated).every((v) => typeof v === 'string' && v.trim()))
    bad('"generated" must be a table of path to command');
  for (const p of Object.keys(c.generated))
    if (p.split('/').some((seg) => ['', '.', '..'].includes(seg)))
      bad(`generated path "${p}" must be relative inside the repo, as git prints it`);
  validateQuarantine(c.quarantine, c.testGlobs, bad);
  if (c.smoke !== null && !(typeof c.smoke === 'string' && c.smoke.trim())) bad('"smoke" must be a non-empty command string');
  if (typeof c.review !== 'boolean') bad('"review" must be true or false');
  if (typeof c.fixLowFindings !== 'boolean') bad('"fixLowFindings" must be true or false');
  if (typeof c.approveAllowEdits !== 'boolean') bad('"approveAllowEdits" must be true or false');
  if (typeof c.reviewFallback !== 'boolean') bad('"reviewFallback" must be true or false');
  if (typeof c.lastResortReview !== 'boolean') bad('"lastResortReview" must be true or false');
  const windows = c.reviewWindows;
  const positive = (n) => typeof n === 'number' && n > 0;
  if (!windows || typeof windows !== 'object' || Array.isArray(windows))
    bad('"reviewWindows" must be a table of family to { hours, tokens }');
  for (const [family, w] of Object.entries(windows))
    if (!positive(w?.hours) || !positive(w?.tokens)) bad(`reviewWindows "${family}" needs positive numbers "hours" and "tokens"`);
  const light = c.lightReview;
  if (light !== null && !(Number.isInteger(light?.maxLines) && light.maxLines >= 0 && typeof light.effort === 'string' && light.effort))
    bad('"lightReview" must be null or { maxLines: integer ≥ 0, effort: string }');
  if (!SEVERITIES.includes(c.reviewBlock)) bad(`"reviewBlock" must be one of ${SEVERITIES.join(', ')}`);
  if (typeof c.refineIssues !== 'boolean') bad('"refineIssues" must be true or false');
  if (typeof c.learnStart !== 'boolean') bad('"learnStart" must be true or false');
  if (c.cardBudgetUsd !== null && !(typeof c.cardBudgetUsd === 'number' && c.cardBudgetUsd > 0))
    bad('"cardBudgetUsd" must be a positive number');
  if (c.mutation !== null && !(typeof c.mutation === 'string' && c.mutation.trim())) bad('"mutation" must be a non-empty command string');
  const acc = c.acceptance;
  if (!acc || typeof acc !== 'object' || Array.isArray(acc)) bad('"acceptance" must be a table of name to command');
  for (const [name, cmd] of Object.entries(acc))
    if (!NAME.test(name) || typeof cmd !== 'string' || !cmd.trim())
      bad(`acceptance "${name}" needs a plain name and a non-empty command string`);
  if (c.linearProject !== null && !(typeof c.linearProject === 'string' && c.linearProject.trim()))
    bad('"linearProject" must be a non-empty string');
  if (c.dailyBudgetUsd !== null && !(typeof c.dailyBudgetUsd === 'number' && c.dailyBudgetUsd > 0))
    bad('"dailyBudgetUsd" must be a positive number');
  const pl = c.planLimits;
  const pct = (n) => typeof n === 'number' && n > 0 && n <= 100;
  if (pl !== null && !(table(pl) && Object.keys(pl).sort().join() === 'fiveHour,week' && pct(pl.fiveHour) && pct(pl.week)))
    bad('"planLimits" must be null or { fiveHour, week }, each a percent above 0 and at most 100');
  if (!Array.isArray(c.lastResort) || !c.lastResort.every((p) => PROVIDERS.includes(p))) bad('"lastResort" must be a list of providers');
  const lrl = c.lastResortLimits;
  if (!(table(lrl) && Object.keys(lrl).sort().join() === 'fiveHour,week' && pct(lrl.fiveHour) && pct(lrl.week)))
    bad('"lastResortLimits" must be { fiveHour, week }, each a percent above 0 and at most 100');
  const rr = c.routineReview;
  if (
    rr !== null &&
    !(table(rr) && positive(rr.maxLines) && Array.isArray(rr.riskPaths) && rr.riskPaths.every((p) => typeof p === 'string'))
  )
    bad('"routineReview" must be null or { maxLines, riskPaths }');
  if (!Number.isInteger(c.followUpsPerDay) || c.followUpsPerDay < 0) bad('"followUpsPerDay" must be an integer ≥ 0');
  if (!Number.isInteger(c.followUpOpenMax) || c.followUpOpenMax < 0) bad('"followUpOpenMax" must be an integer ≥ 0');
  if (!Number.isInteger(c.followUpHoldAt) || c.followUpHoldAt < 0) bad('"followUpHoldAt" must be an integer ≥ 0');
  for (const k of ['staleDays', 'followUpStaleDays']) if (!Number.isInteger(c[k]) || c[k] < 0) bad(`"${k}" must be an integer ≥ 0`);
  if (!Array.isArray(c.staleSkipProjects) || !c.staleSkipProjects.every((v) => typeof v === 'string'))
    bad('"staleSkipProjects" must be an array of strings');
  if (!Number.isInteger(c.worktreeKeepDays) || c.worktreeKeepDays < 0) bad('"worktreeKeepDays" must be an integer ≥ 0');
  if (!positive(c.selfMergeTimeoutMinutes)) bad('"selfMergeTimeoutMinutes" must be a positive number');
  for (const d of c.shareDirs) if (d.includes('..') || d.startsWith('/')) bad(`shareDirs entry "${d}" must be a plain relative name`);
  return c;
}

/**
 * keel.json from the work tree top, for a HEAD with no commit yet (REQ-SLOT-6): before the first commit there is no ref
 * to read, and nothing is gated, so the file on disk is the only policy. Without one, a usage error, never a git stack trace.
 */
function workTreeConfigText(repo) {
  const file = join(git(['rev-parse', '--show-toplevel'], repo).trim(), 'keel.json');
  if (!existsSync(file)) throw new UsageError('no commits yet and no keel.json in the working tree: run `keel init`, or commit keel.json');
  return readFileSync(file, 'utf8');
}

/** The length of the default ladder before REQ-RUN-35 cut it (REQ-RUN-39). */
const LEGACY_DEFAULT_TIERS = 4;

/**
 * Config comes from keel.json at a git ref — for the gate, the base commit — so the change under test
 * cannot rewrite its own rules (REQ-CFG-1).
 */
export function loadConfig(repo, ref) {
  const text = ref === 'HEAD' && !headHasCommit(repo) ? workTreeConfigText(repo) : showFile(ref, 'keel.json', repo);
  const user = text === null ? {} : JSON.parse(text);
  const unknown = Object.keys(user).filter((k) => !own(DEFAULTS, k));
  if (unknown.length) throw new Error(`keel.json: unknown keys: ${unknown.join(', ')}`);
  const config = { ...structuredClone(DEFAULTS), ...user };
  if (config.testCommand && !own(user, 'heldOutCommand')) config.heldOutCommand = config.testCommand;
  // Preserve whether heldOutCommand was omitted: gate and run then target held-out files without changing the
  // public heldOutCommand fallback or treating an explicitly equal command as implicit (REQ-GATE-10, REQ-RUN-17).
  config.heldOutFilesCommand = !own(user, 'heldOutCommand') ? config.testFilesCommand : null;
  // shareDirs written in keel.json are dirs the checks need; the defaults are only linked when present (REQ-GATE-49).
  config.shareDirsRequired = own(user, 'shareDirs');
  // Only the default protected list skips placeholder env files; a list keel.json writes is read as written (REQ-RUN-95).
  config.protectedDefault = !own(user, 'protected');
  if (table(config.startTier)) {
    // startTier merges over the default floors, so a partial table keeps the others (REQ-CFG-1). Default floors follow
    // the configured ladder; floors written in keel.json are validated as written.
    const written = own(user, 'startTier') ? user.startTier : {};
    config.startTier = { ...structuredClone(DEFAULTS.startTier), ...written };
    if (Array.isArray(config.tiers) && config.tiers.length)
      for (const k of Object.keys(DEFAULTS.startTier))
        if (!own(written, k)) config.startTier[k] = Math.min(config.startTier[k], config.tiers.length - 1);
  }
  // The machine owner's choice beats keel.json: a small plan is the owner's, not the repo's (REQ-GATE-56).
  if (process.env.KEEL_LAST_RESORT_REVIEW === '0') config.lastResortReview = false;
  // An index past the default ladder but inside the four-tier one before REQ-RUN-35 was written for that one: it named the other family's top tier then,
  // so it gets the REQ-RUN-28 default, loudly (REQ-RUN-39). Past tiers keel.json sets itself, it stays an error.
  const legacy =
    own(user, 'heldOutAuthorTier') &&
    !own(user, 'tiers') &&
    Number.isInteger(user.heldOutAuthorTier) &&
    Array.isArray(config.tiers) &&
    user.heldOutAuthorTier >= config.tiers.length &&
    user.heldOutAuthorTier < LEGACY_DEFAULT_TIERS;
  if (legacy)
    process.stderr.write(
      `keel: WARN keel.json heldOutAuthorTier ${user.heldOutAuthorTier} is past the default tiers (${config.tiers.length}); using the strongest tier of the other family. Remove the line.\n`,
    );
  if ((legacy || !own(user, 'heldOutAuthorTier')) && Array.isArray(config.tiers) && config.tiers.length) {
    // Held-out tests from the other family by default, so M/L cards need no human (REQ-RUN-28); null opts out.
    const family = (t) => t?.family ?? t?.provider;
    // A last-resort provider writes no held-out tests unless lastResortReview allows it (REQ-RUN-64): then the
    // strongest tier off lastResort above tier 0, a fresh session of the builder's family.
    const usable = (t) => config.lastResortReview !== false || !(config.lastResort ?? []).includes(family(t));
    let other = config.tiers.findLastIndex((t) => family(t) !== family(config.tiers[0]) && usable(t));
    if (other === -1 && config.lastResortReview === false) other = config.tiers.findLastIndex((t, i) => i > 0 && usable(t));
    config.heldOutAuthorTier = other === -1 ? null : other;
  }
  return validate(config);
}

const list = (v) =>
  v
    ? v
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
    : [];

// A `paths`/`allowEdits` value is a comma list or a JSON array of strings; a stray bracket or quote would be a glob that matches nothing (REQ-CARD-5).
const pathList = (where, field, v) => {
  let items;
  try {
    const parsed = JSON.parse(v);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) items = parsed.map((p) => p.trim()).filter(Boolean);
  } catch {
    // Not JSON (REQ-CARD-5 allows this): read it as a comma list.
  }
  items ??= list(v);
  for (const item of items)
    if (/[[\]"]/.test(item))
      throw new CardError(
        `${where}: ${field} item ${JSON.stringify(item)} holds a bracket or quote; write a comma list or a JSON array of strings`,
      );
  return items;
};

const NEW_MARK = /(?:^|\s+)\(new\)$/i;

/**
 * `paths` with each trailing ` (new)` marker taken off, and the marked paths (REQ-CARD-6), so a file the card creates
 * is a real path for scope and is not reported missing on base (REQ-LINEAR-44).
 */
function markedPaths(where, v) {
  const paths = [];
  const newPaths = [];
  for (const item of pathList(where, 'paths', v)) {
    if (!NEW_MARK.test(item)) {
      paths.push(item);
      continue;
    }
    const path = item.replace(NEW_MARK, '');
    if (!path) throw new CardError(`${where}: paths item ${JSON.stringify(item)} names no path; write "<path> (new)"`);
    paths.push(path);
    newPaths.push(path);
  }
  return { paths, newPaths };
}

/** `allowEdits` opens locked files that exist, so a ` (new)` marker there is an error (REQ-CARD-6). */
function allowEditsList(where, v) {
  const items = pathList(where, 'allowEdits', v);
  const marked = items.find((p) => NEW_MARK.test(p));
  if (marked)
    throw new CardError(
      `${where}: allowEdits lists existing files only; ${JSON.stringify(marked)} is marked new: put a new file in paths as "<path> (new)"`,
    );
  return items;
}

/**
 * `approvedEdits`: the allowEdits paths another family approved (REQ-RUN-30), which the gate still proves (REQ-GATE-44).
 * Each must be an allowEdits item, or the card would name a proof for a file it does not open (REQ-SHIP-32).
 */
function approvedEditsList(where, v, allowEdits) {
  const items = pathList(where, 'approvedEdits', v);
  const stray = items.find((p) => !allowEdits.includes(p));
  if (stray) throw new CardError(`${where}: approvedEdits item ${JSON.stringify(stray)} is not in allowEdits; list it in allowEdits too`);
  return items;
}

// The same fenced block `src/linear.js` reads from an issue description (REQ-LINEAR-12).
const KEEL_BLOCK = /```keel[ \t]*\n([\s\S]*?)```[ \t]*\n?/;

/**
 * Parse a card: `key: value` header lines before the first `## ` heading, and the lines of a ```keel block anywhere
 * (REQ-LINEAR-12); the whole file is the task text. Every rejection is a CardError naming the file (or, for a card built
 * from an issue, its id) and what is allowed (REQ-CARD-2).
 */
export function parseCard(text, file) {
  const title = /^#\s+(.+)$/m.exec(text)?.[1].trim() ?? basename(file ?? 'card.md', '.md');
  const id = /^([A-Z]+-\d+)/.exec(title)?.[1] ?? basename(file ?? 'card.md', '.md');
  const where = `card ${file ?? id}`;
  const fields = {};
  const add = (key, value, from) => {
    if (!FIELDS.includes(key)) throw new CardError(`${where}: unknown header "${key}"${from} (allowed: ${FIELDS.join(', ')})`);
    if (own(fields, key)) throw new CardError(`${where}: header "${key}" is given twice${from}`);
    fields[key] = value.trim();
  };
  const block = KEEL_BLOCK.exec(text);
  const rest = block ? text.replace(KEEL_BLOCK, '') : text;
  for (const line of rest.split(/^## /m)[0].split('\n')) {
    const m = /^([A-Za-z]+):\s*(.*)$/.exec(line.trim());
    if (m) add(m[1], m[2], '');
  }
  // REQ-LINEAR-12: the block's rules are linear.js's: `key: value` per line, a YAML list is not read; a key also in the header is an error.
  for (const line of (block?.[1] ?? '').split('\n').filter((l) => l.trim())) {
    const kv = /^([A-Za-z]+):\s*(.*)$/.exec(line);
    if (!kv) {
      const hint = /^\s*-\s/.test(line) ? ' (a YAML list is not read: write `paths: a, b` on one line)' : '';
      throw new CardError(`${where}: malformed line in its keel block: "${line.trim()}"${hint}`);
    }
    add(kv[1], kv[2], ' (in the keel block or the header)');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new CardError(`${where}: id "${id}" must match [A-Za-z0-9._-], max 64 chars`);
  if (!Object.keys(fields).length)
    throw new CardError(
      `${where}: no header lines; start the card with "kind: <kind>" and "size: <S|M>" lines before the first "## " heading (kind: ${KINDS.join(', ')}; size: ${SIZES.join(', ')})`,
    );
  // REQ-CARD-2: every bad or missing header is named in one message, so a script need not rerun to find the next.
  const problems = [];
  const header = (key, allowed) => {
    const value = fields[key];
    if (allowed.includes(value)) return value;
    const why = value === undefined ? 'is missing' : 'is invalid';
    problems.push(`header "${key}:" ${why}; ${key} "${value}" is not one of ${allowed.join(', ')}`);
    return undefined;
  };
  const kind = header('kind', KINDS);
  const size = header('size', SIZES);
  if (problems.length) throw new CardError(`${where}: ${problems.join('; ')}`);
  const acceptance = list(fields.acceptance);
  for (const a of acceptance) if (!NAME.test(a)) throw new CardError(`${where}: acceptance name "${a}" must match [A-Za-z0-9_-]+`);
  const { paths, newPaths } = markedPaths(where, fields.paths);
  const allowEdits = allowEditsList(where, fields.allowEdits);
  // REQ-CFG-3: a card can only widen the test scope (REQ-GATE-103), so `full` is its one value.
  if (own(fields, 'testScope') && fields.testScope !== 'full')
    throw new CardError(`${where}: testScope "${fields.testScope}" is not allowed; the only card value is full`);
  return {
    id,
    title,
    kind,
    size,
    paths,
    newPaths,
    allowEdits,
    // Only a card that gives the field gets the key: the card hash keys saved held-out dirs and resumes (REQ-RUN-17).
    ...(own(fields, 'approvedEdits') ? { approvedEdits: approvedEditsList(where, fields.approvedEdits, allowEdits) } : {}),
    acceptance,
    heldOut: fields.heldOut || null,
    // Only a card that gives the field gets the key, as for approvedEdits (REQ-RUN-17).
    ...(own(fields, 'testScope') ? { testScope: 'full' } : {}),
    text,
  };
}

/**
 * The text of a card's `## Prevention` section, up to the next `#` or `##` heading, or null when it has none
 * (REQ-CARD-27). The card text may be a card file or an issue mapped by `cardFromIssue`.
 */
export function preventionSection(text) {
  const m = /^##[ \t]+Prevention\b[^\n]*\n?([\s\S]*?)(?=^#{1,2}[ \t]|(?![\s\S]))/im.exec(text ?? '');
  return m ? m[1] : null;
}

/**
 * The `keel report --recur` class (REQ-LED-20) a card's `## Prevention` section names on a `Recur class: <class>` line,
 * else null (REQ-CARD-27, REQ-LED-23). A list marker, bold around the label, and a code span around the class are
 * allowed; an empty class is none.
 */
export function recurClass(text) {
  const section = preventionSection(text);
  if (section === null) return null;
  const m = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?Recur class:(?:\*\*)?[ \t]*(.*)$/im.exec(section);
  const value = m?.[1]
    .trim()
    .replace(/^`(.*)`$/, '$1')
    .trim();
  return value || null;
}

/** Read and parse a card file; a file that cannot be read is a CardError naming it (REQ-CARD-2). */
export function readCard(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    // REQ-CARD-2: only a file-system refusal (ENOENT, EISDIR, EACCES, …) is the caller's mistake; anything else stays thrown.
    if (typeof e?.code === 'string' && e.syscall) throw new CardError(`card ${file}: cannot read it (${e.code})`);
    throw e;
  }
  return parseCard(text, file);
}

/**
 * A path with symlinks resolved and, on a case-insensitive filesystem, its true letter case (realpath.native), so an alias
 * of the repo (`/var` for `/private/var`, or a directory named in other letter case) cannot pass an in-repo card off as outside it
 * (REQ-CARD-3). A missing file resolves through its parent.
 */
function canonical(path) {
  const p = resolve(path);
  if (existsSync(p)) return realpathSync.native(p);
  return join(canonical(dirname(p)), basename(p));
}

/** A card inside the repo is read from the base commit, so the change under test cannot rewrite it (REQ-CARD-3). */
export function readTrustedCard(repo, base, file) {
  const rel = relative(canonical(repo), canonical(file));
  if (rel.startsWith('..')) return readCard(file);
  const text = showFile(base, rel, repo);
  if (text === null) throw new CardError(`card ${rel} is not in the base commit; commit it to the base first or keep it outside the repo`);
  return parseCard(text, file);
}

/** Card text for the builder: the held-out location is removed so the builder cannot look for it (REQ-GATE-10). */
export const builderText = (card) => card.text.replace(/^[^\S\n]*heldOut:.*(?:\n|$)/gm, ''); // every line parseCard reads as heldOut
