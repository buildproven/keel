import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QUOTA_WAITS, resetTime } from './chain.js';
import { removeParkedWorktree } from './clean.js';
import { CardError, loadConfig, parseCard } from './config.js';
import { exec, git } from './git.js';
import { appendJsonl, attemptCost, readJsonl, readLedger, reviewCostOf, stateDir } from './ledger.js';
import { nextReset, ownerPlanLimits, planLine, readPlan, reservedProviders, savePlan } from './plan.js';
import { buildPrompt, run } from './run.js';
import { family } from './review.js';
import { UsageError } from './usage.js';

/** The fixed list of past cards `keel bench` replays (REQ-BENCH-4). */
export const BENCH_CARDS = fileURLToPath(new URL('../bench/cards.json', import.meta.url));
/** One row per card per bench run (REQ-BENCH-5). */
export const benchResultsFile = (dir = stateDir()) => join(dir, 'bench-results.jsonl');
/**
 * The bench list of a repo (REQ-BENCH-5): its own `bench/cards.json` when it has one, else Keel's, so `keel bench`
 * in the Keel checkout and `keel bench --repo <dir>` with a list of that repo's cards both work.
 */
export const benchCardsFile = (repo) => (existsSync(join(repo, 'bench', 'cards.json')) ? join(repo, 'bench', 'cards.json') : BENCH_CARDS);

const MIN = 60_000;
const RESET_MARGIN_MS = 2 * MIN; // as keel chain (REQ-CHAIN-2)
const NO_RESET_WAIT_MS = 30 * MIN; // a quota stop that names no reset, as keel chain
const REV = /^[^-\s]\S*$/; // a commit SHA or ref; never an option
const URL_LIKE = /^(?:[a-z][\w+.-]*:\/\/|[\w.-]+@[\w.-]+:)/i;
const hash = (s) => createHash('sha256').update(s).digest('hex');
const firstOf = (e, keys) => keys.map((k) => e?.[k]).find((v) => v !== undefined);

/**
 * The bench cards of `file` (REQ-BENCH-4, -8). A file that cannot be read, is not JSON, or has no `cards` list is a
 * CardError; an entry that is wrong in itself gets a `problem` instead, so a dry run names every bad card at once.
 * A repo that is a relative path is taken from the repo the list is in (`<repo>/bench/cards.json`); `card` is the
 * card text, or a card file in that repo. The id defaults to the card's own.
 */
export function readBenchCards(file = BENCH_CARDS) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new CardError(`bench cards ${file}: ${e.code ? `cannot read it (${e.code})` : `not valid JSON (${e.message})`}`);
  }
  const list = Array.isArray(doc) ? doc : doc?.cards;
  if (!Array.isArray(list)) throw new CardError(`bench cards ${file}: no "cards" list`);
  const root = resolve(dirname(file), '..');
  return list.map((e, i) => {
    const repo = firstOf(e, ['repo', 'repository']);
    const base = firstOf(e, ['base', 'baseCommit', 'base_commit']);
    const head = firstOf(e, ['head', 'mergedHead', 'merged_head', 'merged']);
    let card = firstOf(e, ['card', 'text', 'cardText', 'card_text']);
    if (typeof card === 'string' && !card.includes('\n') && existsSync(resolve(root, card)))
      card = readFileSync(resolve(root, card), 'utf8');
    const c = {
      ...e,
      id: typeof e?.id === 'string' ? e.id : `#${i + 1}`,
      repo: typeof repo === 'string' && repo && !URL_LIKE.test(repo) ? resolve(root, repo) : repo,
      base,
      head,
      card,
    };
    const bad = [];
    if (e?.id !== undefined && typeof e.id !== 'string') bad.push('id');
    if (typeof repo !== 'string' || !repo) bad.push('repo');
    if (typeof card !== 'string' || !card) bad.push('card');
    if (typeof base !== 'string' || !REV.test(base)) bad.push('base');
    if (head !== undefined && (typeof head !== 'string' || !REV.test(head))) bad.push('head');
    if (e?.install !== undefined && !(typeof e.install === 'string' && e.install.trim())) bad.push('install');
    if (bad.length) return { ...c, problem: `missing or invalid ${bad.join(', ')}` };
    try {
      c.parsed = parseCard(card, `${typeof e.id === 'string' ? e.id : `card-${i + 1}`}.md`);
    } catch (err) {
      if (!(err instanceof CardError)) throw err;
      return { ...c, problem: err.message };
    }
    if (typeof e.id !== 'string') c.id = c.parsed.id;
    else if (c.parsed.id !== e.id) return { ...c, problem: `its card text is card ${c.parsed.id}` };
    return c;
  });
}

/** `--k`, `--tier`, `--only` of `keel bench` (REQ-BENCH-5); a bad value is a usage error. */
export function benchOptions({ k, tier, only } = {}) {
  if (k !== undefined && !/^[1-9][0-9]*$/.test(String(k))) throw new UsageError('--k must be a positive integer');
  if (tier !== undefined && tier !== null && !/^[0-9]+$/.test(String(tier))) throw new UsageError('--tier must be a tier index (0, 1, …)');
  return { k: k === undefined ? 3 : Number(k), tier: tier === undefined || tier === null ? null : Number(tier), only: only ?? null };
}

/** The commit a SHA or ref names in `dir`, or null. */
const commitOf = (dir, rev) => {
  const r = exec('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], dir);
  return r.status === 0 ? r.stdout.trim() : null;
};

/**
 * A mirror of `repo` in the state dir that holds every given commit, fetched again when one is missing. Returns
 * `{ dir }` or `{ error }`. Only clones and fetches: nothing is ever pushed from it.
 */
function mirrorOf(repo, revs, root = join(stateDir(), 'bench', 'mirrors')) {
  const dir = join(root, `${basename(repo).replace(/\.git$/, '')}-${hash(repo).slice(0, 8)}.git`);
  if (!existsSync(dir)) {
    mkdirSync(root, { recursive: true });
    const r = exec('git', ['clone', '--quiet', '--mirror', repo, dir], root);
    if (r.status !== 0) return { error: `cannot clone ${repo}: ${`${r.stderr}${r.stdout}`.trim().slice(-300)}` };
  } else {
    // A ref may have moved, and a SHA may be new: fetch unless every listed SHA is here already.
    const pinned = revs.every((s) => /^[0-9a-f]{40}$/.test(s) && commitOf(dir, s));
    const r = pinned ? { status: 0 } : exec('git', ['fetch', '--quiet', '--prune', 'origin'], dir);
    if (r.status !== 0) return { error: `cannot fetch ${repo}: ${`${r.stderr}${r.stdout}`.trim().slice(-300)}` };
  }
  return { dir };
}

/** One mirror per repo for a list of cards, each fetched once for all their commits. */
function mirrors(cards) {
  const out = new Map();
  for (const repo of new Set(cards.filter((c) => !c.problem).map((c) => c.repo))) {
    const revs = cards.filter((c) => c.repo === repo && !c.problem).flatMap((c) => [c.base, c.head].filter(Boolean));
    out.set(repo, mirrorOf(repo, revs));
  }
  return out;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * `keel bench --dry-run` (REQ-BENCH-8): every card parses and its base (and head, when listed) commit exists in its
 * repo. Runs no worker and reads no plan window; it only clones or fetches the repos. Lines go to `out`.
 * Returns `{ ok, problems, exitCode }`.
 */
export function benchDryRun({ cards, log = () => {}, out = log }) {
  const repos = mirrors(cards);
  const problems = [];
  for (const c of cards) {
    const mine = [];
    if (c.problem) mine.push(c.problem);
    else {
      const m = repos.get(c.repo);
      if (m.error) mine.push(m.error);
      else
        for (const k of ['base', 'head'])
          if (c[k] !== undefined && !commitOf(m.dir, c[k])) mine.push(`${k} commit ${c[k]} not found: missing from ${c.repo}`);
    }
    for (const p of mine) out(`bench: ${c.id}: ${p}`);
    problems.push(...mine.map((p) => ({ id: c.id, problem: p })));
  }
  const bad = new Set(problems.map((p) => p.id)).size;
  out(`bench: dry run: ${cards.length - bad} of ${cards.length} cards ready; ${plural(problems.length, 'problem')}`);
  return { ok: problems.length === 0, problems, exitCode: problems.length ? 1 : 0 };
}

/** The Claude Code version on this machine, or null when `claude --version` fails (REQ-BENCH-5). */
export function claudeVersion() {
  const r = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/**
 * The config a bench trial builds with (REQ-BENCH-5): learned routing off, so every trial starts where the card's
 * rules say, and with `--tier n` the ladder from tier n up. The held-out author keeps its tier when that is in the
 * ladder; else it is the strongest tier of its family left, or the strongest tier. A repo whose `keel.json` sets no
 * `install` links its dependency dirs from the checkout, which a fresh clone lacks: the card's own `install` stands in.
 */
function benchConfig(config, tier, install) {
  const out = { ...config, learnStart: false, ...(!config.install && install ? { install } : {}) };
  if (tier === null) return out;
  if (tier >= config.tiers.length) throw new UsageError(`--tier ${tier} is not a tier of the ladder (0..${config.tiers.length - 1})`);
  const tiers = config.tiers.slice(tier);
  const a = config.heldOutAuthorTier;
  let author = a;
  if (a !== null && a >= tier) author = a - tier;
  else if (a !== null) {
    const same = tiers.findLastIndex((t) => family(t) === family(config.tiers[a]));
    author = same === -1 ? tiers.length - 1 : same;
  }
  const floor = (n) => Math.max(0, n - tier);
  return {
    ...out,
    tiers,
    heldOutAuthorTier: author,
    startTier: { L: floor(config.startTier.L), protected: floor(config.startTier.protected) },
  };
}

/**
 * The plan windows before a trial (REQ-BENCH-7), read as `keel poll` reads them (REQ-PLAN-3): the reserved providers,
 * and `full` with the reset time when every provider of the ladder is reserved.
 */
function planCheck({ config, planFn, env, log }) {
  if (!config.planLimits || !planFn) return { reserved: new Map() };
  const { limits, note } = ownerPlanLimits(config.planLimits, env); // REQ-PLAN-9
  const plan = planFn(config);
  savePlan(plan, stateDir()); // the gates of the trial read it for the review window (REQ-PLAN-5)
  log(`bench: plan: ${planLine(plan)}`);
  if (note) log(`bench: ${note}`);
  const reserved = reservedProviders(plan, limits, config.lastResort, config.lastResortLimits);
  const reset = nextReset(plan, limits, config.lastResort, config.lastResortLimits);
  const at = reset ? resetTime(`next reset ${reset}`) : null;
  const providers = new Set(config.tiers.map((t) => t.provider));
  const full = reserved.size > 0 && [...providers].every((p) => reserved.has(p));
  return { reserved, full, reset: at, why: [...reserved].map(([p, w]) => `${p} ${w}`).join('; ') };
}

const tokensOf = (u) => (u ? (u.in ?? 0) + (u.cacheWrite ?? 0) + (u.cached ?? 0) + (u.out ?? 0) : 0);

/** What one trial spent and reached, from the ledger rows of its clone (REQ-BENCH-5). */
function trialOf(result, rows, offset) {
  const builds = rows.filter((r) => !r.role && r.attempt >= 1);
  let tokens = 0;
  let cost = 0;
  let unpriced = false;
  for (const r of rows) {
    tokens += tokensOf(r.usage) + tokensOf(r.reviewUsage);
    const parts = [attemptCost(r)];
    if (r.reviewCost !== undefined || r.reviewUsage) parts.push(reviewCostOf(r));
    for (const c of parts) {
      if (typeof c === 'number') cost += c;
      else unpriced = true;
    }
  }
  const reached = builds.length ? Math.max(...builds.map((r) => r.tier)) : result.pass ? result.tier : null;
  return {
    pass: Boolean(result.pass),
    stopped: result.pass ? null : (result.stopped ?? 'error'),
    attempts: builds.length || (result.attempt ?? 0),
    tierReached: typeof reached === 'number' ? reached + offset : null,
    tokens,
    cost,
    unpriced,
    ...(result.error ? { error: result.error } : {}),
  };
}

/** The state dir bench trials run in (REQ-BENCH-5): their ledger, receipts, worktrees, and caches, kept from Keel's own. */
export const benchStateDir = (dir = stateDir()) => join(dir, 'bench', 'state');
/** What a trial shares with the real state dir: the machine-wide gate slots and run locks, and the plan-window records. */
const SHARED_STATE = ['locks', 'plan.json', 'review-spend.jsonl', 'review-limits.json'];

/**
 * Make the bench state dir under `real` (REQ-BENCH-5), with each SHARED_STATE entry a symlink to the real one, so a
 * bench gate waits for the same slots as every other gate and a bench review counts against the same plan windows,
 * while `keel report`, `--value`, `--dora`, and `--recur` never read a trial's ledger rows or receipts.
 */
function prepareBenchState(real) {
  const dir = benchStateDir(real);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(real, 'locks'), { recursive: true });
  for (const name of SHARED_STATE) {
    const link = join(dir, name);
    const target = join(real, name);
    let stat = null;
    try {
      stat = lstatSync(link);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (stat && !stat.isSymbolicLink()) throw new Error(`bench state ${link} must be a symlink to ${target}; move it away`);
    if (stat && readlinkSync(link) === target) continue;
    if (stat) rmSync(link); // a link to another state dir, from before the state dir moved
    symlinkSync(target, link);
  }
  return dir;
}

/**
 * Run `fn` with Keel's state dir set to `dir` (REQ-BENCH-5): `run`, the gate, and the ledger read the state dir from
 * `KEEL_STATE_DIR` at each call, and a trial is synchronous, so nothing else runs while it is set.
 */
function inStateDir(dir, fn) {
  const before = process.env.KEEL_STATE_DIR;
  process.env.KEEL_STATE_DIR = dir;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.KEEL_STATE_DIR;
    else process.env.KEEL_STATE_DIR = before;
  }
}

/**
 * One trial: a fresh clone of the mirror at its default branch, with a push URL that cannot be reached, built from
 * the card's base by the `keel run` path with no PR and no merge. The clone, its worktree, and its held-out tests are
 * removed after it; the result holds all the bench keeps.
 */
function trial({ card, mirror, config, reserved, runFn, log, n, state }) {
  return inStateDir(state, () => oneTrial({ card, mirror, config, reserved, runFn, log, n }));
}

function oneTrial({ card, mirror, config, reserved, runFn, log, n }) {
  const work = join(stateDir(), 'bench', 'work');
  mkdirSync(work, { recursive: true });
  const clone = mkdtempSync(join(work, `${card.id}-t${n}-`));
  try {
    git(['clone', '--quiet', mirror, clone], work);
    git(['remote', 'set-url', '--push', 'origin', 'keel-bench-never-pushes:/'], clone);
    let result;
    try {
      result = runFn({
        repo: clone,
        card: card.parsed,
        config,
        base: card.base,
        pr: false,
        merge: false,
        reserved,
        log: (m) => log(`bench: ${card.id}: ${m}`),
      });
    } catch (e) {
      // REQ-BENCH-5: a run that throws (a harness fault in one trial) is a failed trial with its error; the bench goes on.
      result = { pass: false, stopped: 'error', error: String(e?.message ?? e).slice(0, 500) };
    }
    return { result, rows: readLedger().filter((r) => r.repo === clone && r.card === card.id) };
  } finally {
    const key = `${basename(clone)}-${hash(resolve(clone)).slice(0, 8)}-${card.id}`; // as run.js names them
    const wt = join(stateDir(), 'worktrees', key);
    if (existsSync(wt)) removeParkedWorktree({ repo: clone, path: wt, branch: `keel/${card.id}`, force: true });
    rmSync(join(stateDir(), 'heldout', key), { recursive: true, force: true });
    rmSync(join(stateDir(), 'heldout', `${key}.card-hash`), { force: true });
    rmSync(clone, { recursive: true, force: true });
  }
}

const pct = (x) => `${Math.round(x * 100)}%`;
const usd = (x) => `$${x.toFixed(2)}`;

/** Passes and trials of a set of bench rows. */
function totals(rows) {
  const trials = rows.reduce((n, r) => n + r.k, 0);
  const passes = rows.reduce((n, r) => n + r.passes, 0);
  return { cards: rows.length, trials, passes, all: rows.filter((r) => r.passK).length };
}

/**
 * An earlier results row in this file's form (REQ-BENCH-6). Rows written by hand or by an older bench may name the
 * same facts `run`/`id`, `pass^k`, `pass@1`; anything else unknown counts as not passed.
 */
function earlierRow(r) {
  if (!r || typeof r !== 'object') return null;
  const card = typeof r.card === 'string' ? r.card : typeof r.id === 'string' ? r.id : null;
  if (!card) return null;
  const k = Number.isInteger(r.k) && r.k > 0 ? r.k : 1;
  const passK = typeof r.passK === 'boolean' ? r.passK : r['pass^k'] === true || r['pass^k'] === 1;
  const pass1 = typeof r.pass1 === 'number' ? r.pass1 : typeof r['pass@1'] === 'number' ? r['pass@1'] : passK ? 1 : 0;
  const passes = Number.isInteger(r.passes) ? r.passes : Math.round(pass1 * k);
  return { bench: String(r.bench ?? r.run ?? r.runId ?? r.at), at: String(r.at ?? ''), tier: r.tier ?? null, card, k, passes, passK };
}

/** The rows of the latest earlier bench run with the same `--tier` (REQ-BENCH-6), or null. */
function previousRun(rows, tier, bench) {
  const mine = rows.map(earlierRow).filter((r) => r && r.bench !== bench && r.tier === tier);
  if (!mine.length) return null;
  const last = mine.reduce((a, b) => (b.at > a.at ? b : a));
  return { bench: last.bench, at: last.at, rows: mine.filter((r) => r.bench === last.bench) };
}

/** The totals, the change from the previous run, and the cards that went from pass^k to fail (REQ-BENCH-6). */
function report({ rows, k, tier, prev, log }) {
  const t = totals(rows);
  const cost = rows.reduce((n, r) => n + r.cost, 0);
  const tokens = rows.reduce((n, r) => n + r.tokens, 0);
  const unpriced = rows.some((r) => r.costUnpriced);
  log(
    `bench: totals: ${plural(t.cards, 'card')}, ${plural(t.trials, 'trial')}: pass@1 ${t.trials ? pct(t.passes / t.trials) : 'n/a'} (${t.passes}/${t.trials}), pass^${k} ${t.cards ? pct(t.all / t.cards) : 'n/a'} (${t.all}/${t.cards} cards), cost ${usd(cost)}${unpriced ? ' (some unpriced)' : ''}, ${tokens} tokens`,
  );
  if (!prev) {
    log(`bench: no earlier bench run with --tier ${tier ?? '(none)'} to compare with`);
    return [];
  }
  const before = new Map(prev.rows.map((r) => [r.card, r]));
  const common = rows.filter((r) => before.has(r.card));
  const now = totals(common);
  const then = totals(common.map((r) => before.get(r.card)));
  const p1 = (x) => (x.trials ? x.passes / x.trials : 0);
  const d = Math.round((p1(now) - p1(then)) * 100);
  log(
    `bench: vs bench ${prev.bench} (${String(prev.at).slice(0, 10)}): pass@1 ${pct(p1(then))} → ${pct(p1(now))} (${d >= 0 ? '+' : ''}${d} pts), pass^${k} ${then.all} → ${now.all} of ${plural(common.length, 'card')}`,
  );
  const regressed = common.filter((r) => before.get(r.card).passK && !r.passK).map((r) => r.card);
  log(regressed.length ? `bench: regressed (pass^${k} → fail): ${regressed.join(', ')}` : 'bench: no card went from pass to fail');
  return regressed;
}

/**
 * `keel bench` (REQ-BENCH-5..7): rebuild each card `k` times from its base commit in a temp clone with the `keel run`
 * path (no push, no PR, no Linear), append one row per card to `bench-results.jsonl`, and print the totals and the
 * change from the previous run with the same `--tier`. Waits out plan limits as `keel chain` does. Resolves
 * `{ exitCode, bench, rows, regressed, stopped }`: 0, 1 when a card regressed, 3 when a plan limit stopped it. Without
 * `cards` it reads `file`, else the list of `repo` (`benchCardsFile`); `dryRun` is `keel bench --dry-run`. The bench's
 * own lines go to `out`, the runs' log lines to `log`.
 */
export async function bench({
  cards: given,
  repo = process.cwd(),
  file = benchCardsFile(repo),
  dryRun = false,
  k = 3,
  tier = null,
  only = null,
  runFn = run,
  configFn = (repo, base) => loadConfig(repo, base),
  planFn = readPlan,
  versionFn = claudeVersion,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  log = () => {},
  out = log,
  resultsFile = benchResultsFile(),
  env = process.env,
}) {
  const cards = given ?? readBenchCards(file);
  if (dryRun) {
    if (only !== null && !cards.some((c) => c.id === only)) throw new UsageError(`--only ${only} is not in the bench card list`);
    return benchDryRun({ cards: cards.filter((c) => only === null || c.id === only), log, out });
  }
  if (only !== null && !cards.some((c) => c.id === only)) throw new UsageError(`--only ${only} is not in the bench card list`);
  const picked = cards.filter((c) => only === null || c.id === only);
  const earlier = readJsonl(resultsFile);
  const id = `${new Date(now()).toISOString().replace(/[-:]|\.\d+/g, '')}-${randomUUID().slice(0, 8)}`;
  const claudeCode = versionFn();
  const repos = mirrors(picked);
  const state = prepareBenchState(stateDir());
  const rows = [];
  let stopped = null;
  for (const listed of picked) {
    const m = repos.get(listed.repo);
    const sha = listed.problem || m.error ? null : commitOf(m.dir, listed.base);
    if (!sha) {
      out(
        `bench: ${listed.id}: skipped: ${listed.problem ?? m.error ?? `base commit ${listed.base} not found: missing from ${listed.repo}`}`,
      );
      continue;
    }
    const card = { ...listed, base: sha }; // a ref in the list is pinned to its commit once, for every trial
    const base = configFn(m.dir, card.base, card);
    const config = benchConfig(base, tier, card.install); // a --tier past the ladder is a usage error, before any run
    const trials = [];
    let waits = 0;
    while (trials.length < k) {
      const plan = planCheck({ config, planFn, env, log });
      let result = null;
      let reset = plan.reset;
      if (!plan.full) {
        const t = trial({ card, mirror: m.dir, config, reserved: plan.reserved, runFn, log, n: trials.length + 1, state });
        result = t.result;
        if (result.stopped !== 'quota') {
          const done = trialOf(result, t.rows, tier ?? 0);
          trials.push(done);
          out(
            `bench: ${card.id} trial ${trials.length}/${k}: ${done.pass ? `PASS tier ${done.tierReached}` : `FAIL (${done.stopped})`}, ${plural(done.attempts, 'attempt')}, ${usd(done.cost)}`,
          );
          continue;
        }
        reset = resetTime(result.failure ?? '') ?? reset;
      }
      // Every provider is over its plan window, or the run stopped for quota: wait for the reset as keel chain does.
      if (++waits > QUOTA_WAITS) {
        stopped = 'quota';
        out(`bench: ${card.id}: stopped (quota): still out of quota after ${QUOTA_WAITS} waits${plan.why ? ` (${plan.why})` : ''}`);
        break;
      }
      const at = now();
      const wake = reset === null ? at + NO_RESET_WAIT_MS : reset + RESET_MARGIN_MS;
      log(`bench: ${card.id}: plan limit; waiting until ${new Date(wake).toString().slice(0, 21)} (wait ${waits} of ${QUOTA_WAITS})`);
      if (wake > at) await sleep(wake - at);
    }
    if (stopped) break;
    const passes = trials.filter((t) => t.pass).length;
    const reached = trials.map((t) => t.tierReached).filter((t) => t !== null);
    const row = {
      bench: id,
      at: new Date(now()).toISOString(),
      card: card.id,
      repo: card.repo,
      base: card.base,
      head: card.head ?? null,
      k,
      tier,
      passes,
      pass1: passes / k,
      passK: passes === k,
      'pass@1': passes / k,
      'pass^k': passes === k ? 1 : 0,
      attempts: trials.reduce((n, t) => n + t.attempts, 0) / k,
      tierReached: reached.length ? Math.max(...reached) : null,
      tokens: trials.reduce((n, t) => n + t.tokens, 0),
      cost: trials.reduce((n, t) => n + t.cost, 0),
      costUnpriced: trials.some((t) => t.unpriced),
      trials,
      claudeCode,
      models: config.tiers.map((t) => `${t.provider}/${t.model}/${t.effort}`),
      promptHash: hash(buildPrompt(card.parsed, config)),
    };
    appendJsonl(resultsFile, row);
    rows.push(row);
    out(
      `bench: ${card.id}: ${passes}/${k} passed, ${row.attempts.toFixed(1)} attempts per trial, tier ${row.tierReached ?? '-'}, ${usd(row.cost)}`,
    );
  }
  const regressed = report({ rows, k, tier, prev: previousRun(earlier, tier, id), log: out });
  return { exitCode: stopped ? 3 : regressed.length ? 1 : 0, bench: id, rows, regressed, stopped };
}

/** `bench` under the name a caller may look for. */
export const runBench = bench;
