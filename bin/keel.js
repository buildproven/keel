#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { autoClean } from '../src/autoclean.js';
import { ISSUE_ID, checkCard, gateCardForIssue, issueBranchHint } from '../src/check-card.js';
import { expectedBranch, listParkedWorktrees, removeParkedWorktree } from '../src/clean.js';
import { CardError, loadConfig, readTrustedCard } from '../src/config.js';
import { BaseError, branchCard, cardBase, defaultBase, findDefaultBase, policyRef } from '../src/defaults.js';
import {
  acSleepAdvice,
  codexModelAdvice,
  doctor,
  headlessProbe,
  keelGateRequired,
  linearDoctor,
  mergeReadiness,
  quarantineLines,
  setupAdvice,
  testScopeLine,
} from '../src/doctor.js';
import { exec, git } from '../src/git.js';
import { dora, formatDora } from '../src/dora.js';
import { escapedDefects, formatEscaped } from '../src/escaped.js';
import { gate, stageLine, utcDay } from '../src/gate.js';
import { fmtMs, formatSlowest, slowestChecks } from '../src/timing.js';
import { audit } from '../src/audit.js';
import { bench, benchCardsFile, benchOptions, readBenchCards } from '../src/bench.js';
import { chain, chainSteps, memoryLine, spawnRun, spawnShip } from '../src/chain.js';
import { keelTest } from '../src/keel-test.js';
import { nightly, nightlyFile } from '../src/nightly.js';
import { authorFamily, fallbackReviewers, family, label, reviewerFor, windowFallback } from '../src/review.js';
import { readPlan, savePlan } from '../src/plan.js';
import { spendFile, windowLine, windowLines, windowUse } from '../src/window.js';
import { writeProposedConfig } from '../src/init.js';
import { writePostDeployWorkflow } from '../src/post-deploy.js';
import { formatReport, ledgerNotice, readJsonl, readLedger, report, stateDir } from '../src/ledger.js';
import { GATE_CONTEXT, gateState, postGateStatus } from '../src/status.js';
import { cardLease, describeConflicts, overlapWarnings } from '../src/lease.js';
import { linearHttpClient } from '../src/linear-http.js';
import { networkFailure } from '../src/network.js';
import { poll, pollExitCode, resolveProject } from '../src/poll.js';
import { describeStop, issueStopNote, run } from '../src/run.js';
import { shipCli } from '../src/ship.js';
import { sizeWarning, stackWarnings } from '../src/stack.js';
import { UsageError } from '../src/usage.js';
import { RECUR_DAYS, formatPreventions, formatRecurring, preventions, readReceipts, readTrains, recurring } from '../src/recur.js';
import { SCOPE_DAYS, formatScope, formatValue, inWindow, scopeReport, value } from '../src/value.js';

const USAGE = `keel — quality gate that picks the model

  keel --version                                              print the version

  keel init [--repo <dir>]                                   detect the project, propose keel.json
  keel gate [--base <ref>] [--card <card.md>] [--author <family>] [--status] [--wait-review <h>] [--repo <dir>]
                                                               verify committed HEAD against base (default: origin's default
                                                               branch); --card ISSUE-ID: the Linear issue's card (--project)
                                                               and the held-out dir keel run wrote for it; without --card,
                                                               a size-S card from the commit types;
                                                               the reviewer is of another family than --author (default:
                                                               KEEL_AUTHOR, else claude inside Claude Code); --status posts
                                                               the keel/gate commit status on HEAD (push it first);
                                                               --wait-review <hours>: when every reviewer is out, wait up
                                                               to that long for the named reset, then review again
  keel run <card.md | ISSUE-ID> [--base <ref>] [--repo <dir>] [--pr | --merge]
                                                               build a card on base (default: origin's default branch,
                                                               fetched first; HEAD without an origin remote): cheapest
                                                               tier first, escalate on gate failure;
                                                               an issue ID builds that Linear issue (as poll --issue);
                                                               --merge also enables GitHub auto-merge of the certified SHA
  keel chain <repo> <ISSUE-ID | card.md | --ship>...         build the issues and cards in order with keel run; at each
                                                               --ship and at the end, ship the branches built since the last
                                                               ship; waits out plan limits and low memory (KEEL_MEMORY_LINE,
                                                               default 40 %), saves a killed run's worktree to
                                                               wip/<id>-<time>, and resumes from <state>/chain/<repo>.json;
                                                               each ship is keel ship <repo> keel/<id>...
  keel ship [--red-main] <repo> [<branch>...]                 merge ready branches as one train: the queued branches and
                                                               every local branch with an open PR (or only those named),
                                                               ONE keel gate --status, ONE PR; bisects a failing train;
                                                               exits 4 while the main nightly is red, unless the train is
                                                               only that fix's keel/<ID> or --red-main is given
  keel ship add <repo> <branch> <card.md> <pr-title> <body.md>
                                                               queue a branch with its card and PR text
  keel ship status [<repo>]                                   the queues, the running train, the last results
                                                               (state: SHIP_STATE_DIR, default ~/.local/state/keel/ship)
  keel bench [--k N] [--tier <n>] [--only <id>] [--dry-run] [--repo <dir>]
                                                               rebuild each card of <repo>/bench/cards.json (else Keel's own
                                                               list) N times (default 3) from its base in a temp clone with
                                                               keel run (no push, PR, or Linear); records pass@1, pass^N, attempts, tier, tokens and
                                                               cost in <state>/bench-results.jsonl and names the cards that
                                                               regressed since the last run with the same --tier; waits out
                                                               plan limits as chain does; --dry-run only checks the cards
                                                               and their commits
  keel poll [--project <name>] [--base <ref>] [--repo <dir>] [--pr | --merge] [--limit N | --issue <ID> | --file-only]
                                                               pick, build, and report on the next N Linear issues (needs LINEAR_API_KEY,
                                                               else LINEAR_BUILDPROVEN_KEY),
                                                               on the base of run; while the main nightly is red, only
                                                               its fix issue (and what that waits on);
                                                               --file-only files queued follow-ups and builds nothing
  keel check-card <card.md | ISSUE-ID> [--repo <dir>] [--base <ref>] [--project <name>]
                                                               check a card before it is built: it parses, and every exact
                                                               path is on base (the base of run) or marked "(new)";
                                                               exits 1 with the fix otherwise
  keel doctor [--repo <dir>] [--base <ref>] [--headless]     run the configured checks on a clean checkout of base; find red ones before a card does;
                                                               --headless also starts one claude -p as a worker does and fails
                                                               when it skips CLAUDE.md (bare mode) or cannot sign in
  keel report [--escaped] [--dora] [--value [--days N]] [--scope [--days N]] [--recur [--json]]
                                                               ledger summary; --escaped lists fix: commits on files of merged
                                                               Keel changes; --dora prints DORA metrics per repo (30 days);
                                                               --value: finished cards, human touch rate, cost, later fixes,
                                                               all over the last N days (default 30); --scope: per repo,
                                                               gates by test scope mode with the median test time, red
                                                               and flaky nights, and the scoped gates that skipped a red
                                                               file (last N days, default 14); --recur: failure
                                                               classes that recur across gates in the last 14 days, to
                                                               prevent at their source, then Preventions: whether each
                                                               prevention card's class fell in the 14 days after its
                                                               merge; --json prints those two lists as JSON
  keel audit [--limit N] [--base <ref>] [--repo <dir>]       review PRs merged in the last 30 days (up to N, default
                                                               500) that only a fallback reviewer saw, with the reviewer
                                                               that was out; findings join the found-work queue under the
                                                               issue the PR closes; keel.json is read at --base (default:
                                                               origin's default branch)
  keel test [--repo <dir>]                                   run testCommand in the working tree inside a machine-wide gate
                                                               slot; exits with its exit code
  keel nightly [--repo <dir>]                                fetch origin, run testCommand (the whole suite) on its default
                                                               branch in a gate slot, record the night in nightly.jsonl; red:
                                                               file one Bug card with the commit range since the last green
                                                               night (needs LINEAR_API_KEY and linearProject); exit 1 when red,
                                                               3 when the machine slept through both runs (no result)
  keel clean [--force | --auto]                               list parked worktrees; --force removes the clean ones;
                                                              --auto removes the finished ones (also before every run and poll)`;

const usageFailure = (reason) => {
  process.stderr.write(`keel: ${reason}\n${USAGE}\n`);
  process.exitCode = 2;
};

// REQ-SHIP-24: `keel ship` hands every argument after `ship` to the merge train as given; keel's options parse none of them.
const shipArgs = process.argv[2] === 'ship' ? process.argv.slice(3) : null;
let parsed;
try {
  parsed = parseArgs({
    args: shipArgs ? [] : process.argv.slice(2),
    allowPositionals: true,
    tokens: true, // keel chain reads the order of its ids and --ship steps (REQ-CHAIN-1)
    options: {
      base: { type: 'string' },
      card: { type: 'string' },
      repo: { type: 'string' },
      pr: { type: 'boolean' },
      merge: { type: 'boolean' },
      force: { type: 'boolean' },
      auto: { type: 'boolean' },
      json: { type: 'boolean' },
      escaped: { type: 'boolean' },
      dora: { type: 'boolean' },
      recur: { type: 'boolean' },
      value: { type: 'boolean' },
      scope: { type: 'boolean' },
      days: { type: 'string' },
      project: { type: 'string' },
      limit: { type: 'string' },
      issue: { type: 'string' },
      'file-only': { type: 'boolean' },
      author: { type: 'string' },
      status: { type: 'boolean' },
      'wait-review': { type: 'string' },
      ship: { type: 'boolean' },
      headless: { type: 'boolean' },
      k: { type: 'string' },
      tier: { type: 'string' },
      only: { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
} catch (e) {
  if (!String(e?.code).startsWith('ERR_PARSE_ARGS')) throw e;
  usageFailure(e.message.split('\n')[0].replace(/\. To specify.*/, ''));
  process.exit(2);
}
const { values, positionals } = parsed;
const [command, arg] = positionals;
const repo = resolve(values.repo ?? '.');
const isDirectory = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch (e) {
    if (e.code === 'ENOENT') return false; // a missing --repo is a usage error (REQ-CLI-2)
    throw e;
  }
};
const log = (m) => process.stderr.write(`keel: ${m}\n`);
/** The commands that read keel.json from git, so they need a git work tree (REQ-CLI-18). */
const REPO_COMMANDS = ['gate', 'run', 'poll', 'doctor', 'audit', 'test', 'nightly'];
/** True when dir is inside a git work tree; a bare repo or a plain directory is not (REQ-CLI-18). Git that cannot start throws. */
const insideWorkTree = (dir) => {
  const r = exec('git', ['rev-parse', '--is-inside-work-tree'], dir);
  if (r.error) throw r.error;
  return r.stdout.trim() === 'true';
};
/** A usage error naming the command, before it reads keel.json from git outside a work tree (REQ-CLI-18). */
const needWorkTree = (cmd, dir) => {
  if (!insideWorkTree(dir)) throw new UsageError(`${cmd} needs a git repository (run it inside a repo)`);
};
/** `--limit` for poll and audit (REQ-LINEAR-8, REQ-CLI-11): a positive integer, else a usage error, never a silent no-op. */
const limitOption = (value, fallback) => {
  const limit = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit must be a positive integer');
  return limit;
};

if (shipArgs) {
  process.exitCode = await shipCli(shipArgs); // a train is async, so a signal reaches it while a gate runs (REQ-SHIP-42)
} else if (values.version && command) {
  // `-v` is not "verbose": with a command it must never stand in for the command (REQ-CLI-5).
  usageFailure(`--version takes no command (got "${command}")`);
} else if (values.version) {
  // The installed package's own version (REQ-CLI-5).
  process.stdout.write(`${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\n`);
} else if (values.help || !command) {
  process.stdout.write(`${USAGE}\n`);
} else {
  // An issue ID that is not a file builds that Linear issue (REQ-CLI-8).
  const isIssueRun = command === 'run' && ISSUE_ID.test(arg ?? '') && !existsSync(arg);
  try {
    if (
      ['init', 'gate', 'run', 'poll', 'check-card', 'doctor', 'audit', 'test', 'nightly', 'bench'].includes(command) &&
      !isDirectory(repo)
    ) {
      throw new UsageError(`--repo ${repo} is not a directory`);
    }
    // Commands that read keel.json from git need a work tree; outside one, say so instead of a git stack trace (REQ-CLI-18).
    if (REPO_COMMANDS.includes(command)) needWorkTree(command, repo);
    if (values.author !== undefined && command !== 'gate') throw new UsageError('--author is an option of gate only');
    if (values.status && command !== 'gate') throw new UsageError('--status is an option of gate only');
    if (values['wait-review'] !== undefined && command !== 'gate') throw new UsageError('--wait-review is an option of gate only');
    if (values.ship && command !== 'chain') throw new UsageError('--ship is an option of chain only');
    if (values.headless && command !== 'doctor') throw new UsageError('--headless is an option of doctor only'); // REQ-CLI-21
    // REQ-BENCH-5: the bench options belong to bench only.
    for (const o of ['k', 'tier', 'only', 'dry-run'])
      if (values[o] !== undefined && command !== 'bench') throw new UsageError(`--${o} is an option of bench only`);
    if (values.days !== undefined && !(command === 'report' && (values.value || values.scope)))
      throw new UsageError('--days is an option of report --value or --scope only');
    const waitReviewHours = values['wait-review'] === undefined ? 0 : Number(values['wait-review']);
    if (!(waitReviewHours >= 0) || (values['wait-review'] !== undefined && !(waitReviewHours > 0)))
      throw new UsageError('--wait-review must be a positive number of hours');
    if (command === 'init') {
      const result = writeProposedConfig(repo);
      if (!result.written) log(`keel.json already exists at ${result.path}; not overwritten`);
      else log(`wrote ${result.path} — review it, then commit it before running keel gate/run`);
      const workflow = writePostDeployWorkflow(repo);
      if (workflow.written)
        log(
          `wrote ${workflow.path} — set the VERCEL_TOKEN secret, the VERCEL_ORG_ID and VERCEL_PROJECT_ID variables, and "smoke" in keel.json`,
        );
    } else if (command === 'gate') {
      const base = values.base ?? defaultBase(repo);
      if (!values.base) log(`base ${base}`);
      // Rules come from the base commit, never from the change under test (REQ-CFG-1).
      const config = loadConfig(repo, base);
      let card;
      if (values.card && ISSUE_ID.test(values.card) && !existsSync(values.card)) {
        // An issue ID gates with the card `keel run` built it from, and its held-out dir (REQ-CARD-17, REQ-CARD-18).
        const issues = () => linearHttpClient().listIssues(resolveProject(values.project, config, repo, 'gate'));
        card = await gateCardForIssue({ repo, id: values.card, issues });
        log(
          `card ${card.id} from Linear: kind ${card.kind}, size ${card.size}${card.heldOut ? ', with its held-out tests' : card.heldOutExpected ? `; no held-out dir at ${card.heldOutExpected}` : ''}`,
        );
      } else if (values.card) card = readTrustedCard(repo, base, values.card);
      else {
        const hint = issueBranchHint(repo); // REQ-CARD-19
        if (hint) log(hint);
        card = branchCard(repo, base);
        log(`no card — ${card.id}: kind ${card.kind}, size S from commit types; pass --card to set scope, size, or held-out tests`);
      }
      // Stacked branches and oversized diffs multiply review rounds and merge conflicts; warn, never block (REQ-GATE-30).
      const size = sizeWarning(repo, base, 'HEAD', card, config);
      // Parallel branches on the same files conflict at merge and gate again (REQ-LEASE-1); warn, never block.
      for (const w of [...stackWarnings(repo, base), ...(size ? [size] : []), ...overlapWarnings(repo, base, log)]) log(`WARN ${w}`);
      // The reviewer is of another family than whoever wrote the change (REQ-CLI-9, REQ-GATE-21).
      const author = authorFamily(values.author, process.env);
      const reviewer = reviewerFor(config, author ? { family: author } : null);
      if (config.review) log(`reviewer ${reviewer ? `${reviewer.provider}/${reviewer.model}` : 'none'} (author ${author ?? 'unknown'})`);
      // A fresh reading of the plan windows, so the review window below uses the provider's own meter (REQ-PLAN-5).
      if (config.review && reviewer && config.tiers.some((t) => t.provider === 'claude' || t.provider === 'codex'))
        savePlan(readPlan(config), stateDir());
      const window = config.review && reviewer ? windowUse(spendFile(), family(reviewer), config.reviewWindows) : null;
      if (window) {
        const first = windowFallback(config, reviewer, spendFile());
        const why = !config.reviewFallback
          ? 'reviewFallback is off'
          : fallbackReviewers(config, reviewer).length
            ? 'no fallback has room'
            : 'no fallback reviewer';
        log(windowLine(window, { first: first && label(first), reviewer: label(reviewer), why }));
      }
      const receipt = gate({
        repo,
        base,
        card,
        config,
        receiptDir: join(stateDir(), 'receipts'),
        cacheDir: join(stateDir(), 'cache'),
        reviewer,
        spendFile: spendFile(),
        slotDir: join(stateDir(), 'locks'), // REQ-GATE-29
        waitReviewHours, // REQ-GATE-28
        log,
      });
      for (const r of receipt.results) log(stageLine(r));
      if (receipt.timing) log(receipt.timing); // REQ-GATE-45
      for (const line of receipt.improve ?? []) log(line); // REQ-GATE-46
      if (!receipt.pass) for (const r of receipt.results.filter((x) => !x.pass && x.output)) process.stderr.write(`${r.output}\n`);
      if (values.json) process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
      process.exitCode = receipt.pass ? 0 : 1;
      if (values.status) {
        // The required keel/gate status on the gated SHA (REQ-CLI-10); the commit must already be on GitHub.
        const status = postGateStatus(repo, receipt, config);
        log(
          status.ok
            ? `status ${GATE_CONTEXT} ${gateState(receipt)} on ${receipt.head}`
            : `status ${GATE_CONTEXT} not posted: ${status.out}`,
        );
        if (!status.ok) process.exitCode = 1;
      }
    } else if (command === 'run' && !isIssueRun) {
      if (!arg) throw new UsageError('run needs a card file or an issue ID');
      autoClean({ log }); // REQ-CLEAN-3: each run starts by removing finished worktrees
      const base = values.base ?? cardBase(repo); // REQ-BASE-1, 2
      const card = readTrustedCard(repo, base, arg);
      const held = cardLease(repo, base, card, log);
      if (held.length) {
        // Another open branch changes the card's files; building now would conflict at merge (REQ-LEASE-2).
        log(`path lease: ${card.id} overlaps ${describeConflicts(held)}; merge or close it first, or narrow the card's paths`);
        process.exitCode = 3;
      } else {
        const result = run({ repo, card, config: loadConfig(repo, base), base, pr: values.pr, merge: values.merge, log });
        log(
          result.pass
            ? `PASS tier ${result.tier}, attempt ${result.attempt}, branch ${result.branch}${result.needsReview ? ' — human review required' : ''}`
            : describeStop(result),
        );
        if (result.pr) log(result.pr.ok ? `PR ${result.pr.out}` : `PR failed:\n${result.pr.out}`);
        process.exitCode = result.pass && (!result.pr || result.pr.ok) && result.merge?.state !== 'failed' ? 0 : 1;
      }
    } else if (command === 'chain') {
      // An ordered card list that waits out quota and memory instead of skipping cards (REQ-CHAIN-1..6).
      const { repo: chainRepo, steps } = chainSteps(parsed.tokens);
      if (!isDirectory(chainRepo)) throw new UsageError(`chain repo ${chainRepo} is not a directory`);
      const result = await chain({ repo: chainRepo, steps, runCard: spawnRun(chainRepo), ship: spawnShip, killLine: memoryLine(), log });
      process.exitCode = result.exitCode;
    } else if (command === 'bench') {
      // Past cards rebuilt from their base commits, k times each, to measure a change to Keel (REQ-BENCH-4..8).
      // The list is the repo's own bench/cards.json, else Keel's; the bench's lines go to stdout, the runs' to stderr.
      const options = benchOptions({ k: values.k, tier: values.tier, only: values.only });
      const file = benchCardsFile(repo);
      log(`bench: cards from ${file}`);
      const cards = readBenchCards(file);
      if (!values['dry-run']) autoClean({ log }); // REQ-CLEAN-3, as each run starts
      const out = (m) => process.stdout.write(`${m}\n`);
      const result = await bench({ ...options, cards, dryRun: Boolean(values['dry-run']), log, out });
      process.exitCode = result.exitCode;
    } else if (command === 'poll' || isIssueRun) {
      // `keel run <ISSUE-ID>` is `keel poll --issue <ISSUE-ID>` (REQ-CLI-8).
      if (isIssueRun) values.issue = arg;
      if (values['file-only'] && values.issue !== undefined) throw new UsageError('--file-only cannot be combined with --issue');
      autoClean({ log }); // REQ-CLEAN-3: each poll pass starts by removing finished worktrees
      const base = values.base ?? cardBase(repo); // REQ-BASE-1, 2
      const limit = limitOption(values.limit, 1);
      const config = loadConfig(repo, base);
      const project = resolveProject(values.project, config, repo, isIssueRun ? 'run' : 'poll');
      if (values.issue !== undefined && !/^[A-Z]+-[0-9]+$/.test(values.issue))
        throw new UsageError(`--issue ${JSON.stringify(values.issue)} must look like BUI-123`);
      const results = await poll({
        repo,
        project,
        client: linearHttpClient(),
        config,
        base,
        pr: values.pr,
        merge: values.merge,
        log,
        limit,
        issue: values.issue ?? null,
        fileOnly: Boolean(values['file-only']),
      });
      for (const r of results) log(`${r.issue ?? '(none)'}: ${r.outcome}${issueStopNote(r.result)}`);
      process.exitCode = pollExitCode(results);
    } else if (command === 'check-card') {
      // The poll's own parse and missing-path check, run when the card is written, not a night later (REQ-CARD-7..10).
      if (!arg) throw new UsageError('check-card needs a card file or an issue ID');
      const base = values.base ?? cardBase(repo); // REQ-BASE-2: the base run and poll build on
      // An issue's project comes from keel.json in git, so check for a work tree only then: a card file that does not
      // parse is still reported without git (REQ-CARD-9, REQ-CLI-18).
      const client = linearHttpClient();
      const project = () => {
        needWorkTree(command, repo);
        return resolveProject(values.project, loadConfig(repo, base), repo, command);
      };
      const issues = () => client.listIssues(project());
      // Prerequisite states and projects, read as the poll reads them (REQ-CARD-28, REQ-LINEAR-65).
      const issueState = (id) => client.issueState(id);
      process.exitCode = await checkCard({ repo, base, target: arg, issues, project, issueState, log, isFile: existsSync });
    } else if (command === 'doctor') {
      const notice = ledgerNotice(); // REQ-REPORT-1..3: first, so old data on a second Mac is never read as current
      if (notice) log(notice);
      const base = values.base ?? 'HEAD';
      const rows = doctor({ repo, base, config: loadConfig(repo, base) });
      for (const r of rows) {
        if (r.kind === 'advice') {
          log(`WARN ${r.output}`); // REQ-CLI-13: never fails the doctor
          continue;
        }
        const took = typeof r.ms === 'number' ? ` (${fmtMs(r.ms)})` : '';
        const state =
          r.kind === 'acceptance'
            ? `INFO acceptance ${r.name} (${r.pass ? 'green' : 'red'})${took}`
            : `${r.pass ? 'PASS' : 'FAIL'} ${r.kind} ${r.name}${took}`;
        log(state);
        if (!r.pass && r.kind !== 'acceptance' && r.output) process.stderr.write(`${r.output}\n`);
      }
      process.exitCode = rows.every((r) => r.pass || r.kind === 'acceptance') ? 0 : 1;
      const config = loadConfig(repo, base);
      for (const w of setupAdvice(config)) log(`WARN ${w}`); // REQ-CLI-15: never fails the doctor
      log(`INFO ${testScopeLine({ repo, base, config })}`); // REQ-CLI-28: nor this; a full scope is said, not failed
      for (const w of codexModelAdvice(config)) log(`WARN ${w}`); // REQ-CLI-25: nor this
      for (const w of acSleepAdvice()) log(`WARN ${w}`); // REQ-CLI-26: nor this; the command reads the Mac, doctor() never does
      // REQ-CLI-27: an expired quarantine entry fails the doctor, as a red check does.
      for (const q of quarantineLines(config, utcDay(new Date()))) {
        log(`${q.level} ${q.text}`);
        if (q.level === 'FAIL') process.exitCode = 1;
      }
      // Merges go to the default branch, so read its protection, not the checked-out branch's (REQ-CLI-4).
      const target = values.base ?? findDefaultBase(repo) ?? 'HEAD';
      const branch = target === 'HEAD' ? git(['symbolic-ref', '--short', 'HEAD'], repo).trim() : target.replace(/^origin\//, '');
      const ready = mergeReadiness({ repo, branch, config });
      log(`INFO merge-ready ${ready.ready ? 'yes' : `no (${ready.reason})`}`);
      for (const line of windowLines(config, spendFile())) log(`INFO ${line}`); // REQ-GATE-27
      log(
        `INFO ${GATE_CONTEXT} required ${keelGateRequired(repo, branch) ? 'yes' : `no (a push after the gate can merge ungated; require ${GATE_CONTEXT} on ${branch})`}`,
      );
      // Room for new Linear issues, when this machine polls Linear (REQ-CLI-16).
      if (await linearDoctor({ env: process.env, client: linearHttpClient, log })) process.exitCode = 1;
      // Opt-in: one real `claude -p` started as a worker, to catch bare mode or a lost sign-in (REQ-CLI-21..23).
      if (values.headless) {
        const probe = headlessProbe(config);
        log(`${probe.level} ${probe.text}`);
        if (probe.level === 'FAIL') {
          if (probe.output) process.stderr.write(`${probe.output.trimEnd()}\n`);
          process.exitCode = 1;
        }
      }
    } else if (command === 'audit') {
      // Cross-family re-review of merges only a fallback reviewer saw (REQ-CLI-11).
      const limit = limitOption(values.limit, 500);
      // Policy from the base, never the primary checkout, which can be stale or on any branch (REQ-CFG-2).
      const results = audit({ repo, config: loadConfig(repo, values.base ?? policyRef(repo)), limit });
      if (!results.length) log('audit: nothing to audit');
      for (const r of results) {
        const at = `audit #${r.pr} ${r.sha.slice(0, 7)}`;
        if (r.outcome === 'unavailable') log(`${at}: unavailable (${r.reviewer}); the next audit retries`);
        else if (r.outcome === 'no-reviewer') log(`${at}: no tier is ${r.from}; not audited`);
        else {
          // Notes below reviewBlock are shown, never filed (REQ-CLI-17).
          const notes = r.findings.length - r.queued;
          const unfiled = notes ? `; ${notes} note(s) below reviewBlock, not filed` : '';
          if (r.outcome === 'pass') log(`${at}: pass by ${r.reviewer}${unfiled}`);
          else
            log(
              `${at}: ${r.queued} finding(s) by ${r.reviewer}; ${r.source ? `queued under ${r.source}` : 'queued with no source (no Closes ID); poll files it in its project'}${unfiled}`,
            );
          for (const f of r.findings) log(`  ${f.severity} ${f.path}:${f.line} ${f.text}`);
        }
      }
      process.exitCode = results.some((r) => r.outcome === 'findings') ? 1 : results.some((r) => r.outcome === 'unavailable') ? 3 : 0;
    } else if (command === 'test') {
      // Builders run their tests through a gate slot, so every test run on the machine queues (REQ-SLOT-2).
      if (arg !== undefined) throw new UsageError('test takes no argument; it runs testCommand from keel.json at HEAD');
      process.exitCode = keelTest({ repo, config: loadConfig(repo, 'HEAD'), slotDir: join(stateDir(), 'locks'), log });
    } else if (command === 'nightly') {
      // The whole suite on origin's default branch, once a day, and one card when it is red (REQ-SUITE-1..4).
      if (arg !== undefined)
        throw new UsageError("nightly takes no argument; it runs testCommand from keel.json on origin's default branch");
      process.exitCode = await nightly({ repo, log });
    } else if (command === 'clean' && values.auto) {
      if (values.force) throw new UsageError('clean takes --force or --auto, not both');
      autoClean({ log });
    } else if (command === 'clean') {
      const worktrees = listParkedWorktrees();
      if (!worktrees.length) log('no parked worktrees');
      for (const w of worktrees) {
        if (!values.force) {
          log(`${w.path} (${w.repo}, ${w.branch ?? 'detached'}, ${w.clean ? 'clean' : 'dirty'})`);
          continue;
        }
        if (!w.own) {
          log(`skipped (on ${w.branch ?? 'a detached HEAD'}, not ${expectedBranch(w)}): ${w.path}`);
          continue;
        }
        if (!w.clean) {
          log(`skipped (dirty): ${w.path}`);
          continue;
        }
        removeParkedWorktree(w);
        log(`removed: ${w.path}`);
      }
    } else if (command === 'report') {
      if (values.json && !values.recur) throw new UsageError('report --json needs --recur');
      if (values.json && (values.escaped || values.dora || values.value || values.scope))
        throw new UsageError('report --json prints only the --recur lists: leave out --escaped, --dora, --value and --scope');
      const notice = ledgerNotice(); // REQ-REPORT-1..3: before any view, so a stale ledger is never read as current
      // REQ-REPORT-12: with --json, stdout is one JSON object, so the notice goes to stderr.
      if (notice) (values.json ? process.stderr : process.stdout).write(`keel: ${notice}\n`);
      // With --value every line uses one window, --days N or 30 (REQ-LED-19); without it the summary is all-time.
      const windowDays = values.days === undefined ? 30 : Number(values.days);
      if (values.days !== undefined && !/^[1-9][0-9]*$/.test(values.days)) throw new UsageError('--days must be a positive integer');
      const now = new Date();
      const windowed = (rows) => (values.value ? inWindow(rows, windowDays, now) : rows);
      const recurLists = () => {
        const receipts = readReceipts(join(stateDir(), 'receipts'));
        const recur = recurring(receipts, { days: RECUR_DAYS, now }); // REQ-LED-20
        // REQ-REPORT-12: only this state dir's ledger rows and trains, never another's.
        return { recur, kept: preventions({ rows: readLedger(), receipts, trains: readTrains(stateDir()), now }) };
      };
      if (values.json) {
        const { recur, kept } = recurLists();
        process.stdout.write(`${JSON.stringify({ recurring: recur, preventions: kept }, null, 2)}\n`);
      } else {
        if (values.value)
          process.stdout.write(
            `Window: last ${windowDays} days (since ${new Date(now.getTime() - windowDays * 86400000).toISOString().slice(0, 10)})\n`,
          );
        process.stdout.write(`${formatReport(report(windowed(readLedger())))}\n`);
        process.stdout.write(`${formatSlowest(slowestChecks(windowed(readJsonl(join(stateDir(), 'gate-times.jsonl')))))}\n`); // REQ-LED-18
        if (values.escaped) process.stdout.write(`${formatEscaped(escapedDefects(readLedger()))}\n`);
        if (values.dora) process.stdout.write(`${formatDora(dora(readLedger()))}\n`);
        if (values.value) process.stdout.write(`${formatValue(value(readLedger(), { windowDays, now }))}\n`);
        if (values.scope) {
          // REQ-REPORT-13: its own window, --days N or 14, over gate-times.jsonl and nightly.jsonl.
          const days = values.days === undefined ? SCOPE_DAYS : Number(values.days);
          const gateRows = readJsonl(join(stateDir(), 'gate-times.jsonl'));
          const list = scopeReport({ gateRows, nightRows: readJsonl(nightlyFile()), days, now });
          process.stdout.write(`${formatScope(list, days, now)}\n`);
        }
        if (values.recur) {
          const { recur, kept } = recurLists();
          process.stdout.write(`${formatRecurring(recur, RECUR_DAYS)}\n${formatPreventions(kept)}\n`);
        }
      }
    } else if (command === 'ship') {
      // REQ-SHIP-24: ship reads its own arguments, so it must come first; an option before it is keel's, not ship's.
      throw new UsageError('ship takes no keel options: run keel ship <repo-dir> [<branch>...] with ship first');
    } else {
      throw new UsageError(`unknown command "${command}"`);
    }
  } catch (e) {
    // REQ-LINEAR-40: a network that cannot be reached stops the command with one line and exit 4, no stack trace.
    const down = networkFailure(e);
    if (down) {
      log(`${command} stopped: network unreachable (${down.host}: ${down.code})`);
      process.exitCode = 4;
    } else if (e instanceof BaseError) {
      // REQ-BASE-3: no base from origin stops the command; a stale local HEAD is never used instead.
      log(`${command} stopped: ${e.message}`);
      process.exitCode = 4;
    } else if (e instanceof CardError) {
      // REQ-CARD-2: a bad card is one line naming the file and what is allowed; the usage text would bury it.
      log(e.message);
      process.exitCode = 2;
    } else if (e instanceof UsageError) usageFailure(e.message);
    else throw e;
  }
}
