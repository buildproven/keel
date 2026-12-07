// REQ-BENCH-4..8: `keel bench` replays past cards from their base commits and tracks pass@1 and pass^k (BUI-2373).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bench, benchDryRun, benchOptions, benchResultsFile, benchStateDir, readBenchCards } from '../src/bench.js';
import { readLedger, stateDir } from '../src/ledger.js';
import { run } from '../src/run.js';
import { FIXTURE_TEST, commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

// Keel commits in the bench's clones, which have no local git identity (the fixture's is in its own .git/config).
for (const k of ['GIT_AUTHOR', 'GIT_COMMITTER']) {
  process.env[`${k}_NAME`] = 'test';
  process.env[`${k}_EMAIL`] = 'test@example.com';
}

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const KEEL = fileURLToPath(new URL('../bin/keel.js', import.meta.url));
const tier = (mode, provider = 'exec') => ({
  provider,
  model: `m-${mode.split(' ')[0]}`,
  effort: 'low',
  command: ['node', FAKE, ...mode.split(' ')],
  family: provider,
});
const cardText = (id) => `# ${id}: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n`;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-bench-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-bench-log-'), 'calls.jsonl');
});

/** A cards.json with the given entries, read back through readBenchCards as `keel bench` reads it. */
function cardsFile(entries) {
  const file = join(tmp('keel-bench-cards-'), 'cards.json');
  writeFileSync(file, JSON.stringify({ cards: entries }, null, 2));
  return readBenchCards(file);
}
const entry = (id, dir, base, over = {}) => ({ id, repo: dir, base, head: base, card: cardText(id), ...over });
const quiet = () => {};
const refsOf = (dir) => g(dir, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean).sort();
const noSleep = async () => {};

test('REQ-BENCH-4 bench/cards.json lists 20 merged cards from at least 4 repos, tiers 0 to 2, at least 5 that first failed', () => {
  const cards = readBenchCards();
  assert.equal(cards.length, 20);
  for (const c of cards) {
    assert.equal(c.problem, undefined, `${c.id}: ${c.problem}`);
    assert.match(c.base, /^[0-9a-f]{40}$/, c.id);
    assert.match(c.head, /^[0-9a-f]{40}$/, c.id);
    assert.match(c.repo, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/, c.id);
    assert.equal(c.parsed.id, c.id, 'the card text is the card of that id');
  }
  assert.equal(new Set(cards.map((c) => c.id)).size, 20, 'no card is listed twice');
  assert.ok(new Set(cards.map((c) => c.repo)).size >= 4, 'at least 4 repos');
  assert.deepEqual([...new Set(cards.map((c) => c.passTier))].sort(), [0, 1, 2], 'passes at tier 0, 1 and 2');
  assert.ok(cards.filter((c) => c.firstFailed).length >= 5, 'at least 5 cards that first failed');
});

test('REQ-BENCH-5 keel bench runs each card k times from its base with keel run, records pass@1, pass^k and spend, and pushes nothing', async () => {
  const { dir, base } = fixtureRepo();
  const script = join(tmp('keel-bench-script-'), 'modes.json');
  writeFileSync(script, JSON.stringify(['good', 'fix-only']));
  const cards = cardsFile([entry('T-1', dir, base), entry('T-2', dir, base)]);
  const before = refsOf(dir);
  const seen = [];
  const states = [];
  const r = await bench({
    cards,
    k: 2,
    runFn: (opts) => {
      seen.push(opts);
      states.push(stateDir());
      return run(opts);
    },
    configFn: (clone, b, c) => fixtureConfig({ tiers: [tier(c.id === 'T-2' ? `script ${script}` : 'good')], maxAttempts: 1 }),
    planFn: null,
    versionFn: () => '9.9.9 (Claude Code)',
    log: quiet,
  });
  assert.equal(seen.length, 4, 'k trials per card');
  for (const o of seen) {
    assert.equal(o.base, base, 'each trial starts from the base commit');
    assert.ok(!o.pr && !o.merge, 'no PR and no merge');
    assert.notEqual(o.repo, dir, 'each trial runs in a temp clone, never the listed repo');
  }
  assert.equal(new Set(seen.map((o) => o.repo)).size, 4, 'a fresh clone per trial');
  for (const o of seen) assert.ok(!existsSync(o.repo), `the temp clone ${o.repo} is removed`);
  for (const worktrees of [join(stateDir(), 'worktrees'), join(benchStateDir(), 'worktrees')])
    assert.deepEqual(existsSync(worktrees) ? readdirSync(worktrees) : [], [], 'no trial worktree is left behind');
  assert.deepEqual(refsOf(dir), before, 'nothing is pushed to the listed repo');

  const rows = readFileSync(benchResultsFile(), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(benchResultsFile(), join(stateDir(), 'bench-results.jsonl'));
  assert.deepEqual(rows, r.rows);
  const [one, two] = rows;
  assert.equal(one.card, 'T-1');
  assert.equal(one.k, 2);
  assert.equal(one.passes, 2);
  assert.equal(one.pass1, 1);
  assert.equal(one.passK, true);
  assert.equal(two.card, 'T-2');
  assert.equal(two.passes, 1);
  assert.equal(two.pass1, 0.5);
  assert.equal(two.passK, false);
  assert.deepEqual(
    two.trials.map((t) => t.pass),
    [true, false],
  );
  for (const row of rows) {
    assert.equal(row.bench, r.bench);
    assert.equal(row.tier, null);
    assert.equal(row.attempts, 1, 'mean attempts per trial');
    assert.equal(row.tierReached, 0);
    assert.equal(row.tokens, 2 * 160, 'every token of both trials (the fake reports 100 in, 50 cached, 10 out)');
    assert.equal(Math.round(row.cost * 100), 2, 'the cost of both trials');
    assert.equal(row.claudeCode, '9.9.9 (Claude Code)');
    assert.match(row.promptHash, /^[0-9a-f]{64}$/);
  }
  assert.deepEqual(one.models, ['exec/m-good/low'], 'the ladder each card was built with');
  assert.deepEqual(two.models, ['exec/m-script/low']);
  assert.equal(one.promptHash === two.promptHash, false, 'the prompt hash is of each card');
  // The trials keep their ledger rows and receipts in the bench state dir, so keel report, --value, --dora and --recur
  // never count a replay; the gate slots and plan records stay shared with the real state dir.
  const real = stateDir();
  const trialState = benchStateDir(real);
  assert.deepEqual(new Set(states), new Set([trialState]), 'every run sees the bench state dir');
  assert.equal(process.env.KEEL_STATE_DIR, real, 'the state dir is restored');
  assert.deepEqual(readLedger(), [], 'no trial row in the real ledger');
  assert.ok(!existsSync(join(real, 'receipts')), 'no trial receipt in the real receipts dir');
  const benchRows = readFileSync(join(trialState, 'ledger.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(benchRows.filter((l) => l.attempt === 1).length, 4, 'the trial rows are in the bench ledger');
  assert.ok(
    benchRows.every((l) => seen.some((o) => o.repo === l.repo)),
    'each row is of a trial clone',
  );
  assert.ok(readdirSync(join(trialState, 'receipts')).length >= 4, 'the trial receipts are in the bench state dir');
  for (const name of ['locks', 'plan.json', 'review-spend.jsonl', 'review-limits.json'])
    assert.equal(readlinkSync(join(trialState, name)), join(real, name), `${name} is shared with the real state dir`);
});

test('REQ-BENCH-5 --tier pins the start tier, --only picks one card, a card install stands in for none, and bad options are usage errors', async () => {
  const { dir, base } = fixtureRepo();
  const cards = cardsFile([entry('T-1', dir, base), entry('T-2', dir, base, { install: 'true' })]);
  assert.match(cardsFile([entry('T-3', dir, base, { install: '' })])[0].problem, /invalid install/);
  const configs = [];
  const r = await bench({
    cards,
    k: 1,
    tier: 1,
    only: 'T-2',
    runFn: (opts) => {
      configs.push(opts.config);
      return { pass: true, tier: 0, attempt: 1, branch: 'keel/T-2', worktree: null };
    },
    configFn: () => fixtureConfig({ tiers: [tier('crash'), tier('good')] }),
    planFn: null,
    versionFn: () => null,
    log: quiet,
  });
  assert.equal(configs.length, 1, 'only T-2 ran');
  assert.deepEqual(
    configs[0].tiers.map((t) => t.model),
    ['m-good'],
    'the ladder starts at tier 1',
  );
  assert.equal(configs[0].learnStart, false, 'no learned start moves it');
  assert.equal(configs[0].install, 'true', "the card's install, since keel.json sets none");
  assert.equal(r.rows[0].card, 'T-2');
  assert.equal(r.rows[0].tier, 1);
  assert.equal(r.rows[0].tierReached, 1, 'tiers are reported in the full ladder');

  // The held-out author keeps its tier in the cut ladder, or moves to the strongest tier of its family left.
  const ladder = [tier('good', 'fam-a'), tier('good', 'fam-b'), tier('good', 'fam-a'), tier('good', 'fam-b')];
  const authors = [];
  for (const heldOutAuthorTier of [0, 3])
    await bench({
      cards,
      k: 1,
      tier: 1,
      only: 'T-1',
      runFn: (opts) => {
        authors.push(opts.config.heldOutAuthorTier);
        return { pass: true, tier: 0, attempt: 1 };
      },
      configFn: () => fixtureConfig({ tiers: ladder, heldOutAuthorTier }),
      planFn: null,
      versionFn: () => null,
      log: quiet,
    });
  assert.deepEqual(authors, [1, 2], 'tier 0 (fam-a) → the fam-a tier 2, now 1; tier 3 → 2');

  const installs = [];
  await bench({
    cards,
    k: 1,
    only: 'T-2',
    runFn: (opts) => {
      installs.push(opts.config.install);
      return { pass: true, tier: 0, attempt: 1 };
    },
    configFn: () => fixtureConfig({ tiers: [tier('good')], install: 'npm ci --repo' }),
    planFn: null,
    versionFn: () => null,
    log: quiet,
  });
  assert.deepEqual(installs, ['npm ci --repo'], "the repo's own install wins over the card's");

  assert.deepEqual(benchOptions({}), { k: 3, tier: null, only: null });
  assert.throws(() => benchOptions({ k: '0' }), /--k must be a positive integer/);
  assert.throws(() => benchOptions({ tier: 'x' }), /--tier must be a tier index/);
  await assert.rejects(
    bench({ cards, only: 'T-9', runFn: () => assert.fail('ran'), log: quiet }),
    /--only T-9 is not in the bench card list/,
  );
  await assert.rejects(
    bench({
      cards,
      tier: 5,
      runFn: () => assert.fail('ran'),
      configFn: () => fixtureConfig({ tiers: [tier('good')] }),
      planFn: null,
      log: quiet,
    }),
    /--tier 5 is not a tier of the ladder/,
  );

  const cli = (...args) => spawnSync(process.execPath, [KEEL, ...args], { encoding: 'utf8', env: process.env });
  const zero = cli('bench', '--k', '0');
  assert.equal(zero.status, 2);
  assert.match(zero.stderr, /--k must be a positive integer/);
  const other = cli('report', '--k', '3');
  assert.equal(other.status, 2);
  assert.match(other.stderr, /--k is an option of bench only/);
});

test('REQ-BENCH-6 bench prints totals and the change from the previous run with the same --tier, naming each card that regressed', async () => {
  const { dir, base } = fixtureRepo();
  const cards = cardsFile([entry('T-1', dir, base), entry('T-2', dir, base)]);
  const prev = (over) => JSON.stringify({ bench: 'old', at: '2026-12-01T00:00:00.000Z', k: 2, tier: null, ...over });
  writeFileSync(
    benchResultsFile(),
    [
      prev({ card: 'T-1', passes: 2, pass1: 1, passK: true }),
      prev({ card: 'T-2', passes: 2, pass1: 1, passK: true }),
      // A later run with another --tier is not the one to compare with.
      prev({ bench: 'other-tier', at: '2026-12-02T00:00:00.000Z', tier: 1, card: 'T-1', passes: 0, pass1: 0, passK: false }),
    ].join('\n') + '\n',
  );
  const passes = { 'T-1': [true, true], 'T-2': [true, false] };
  const lines = [];
  const r = await bench({
    cards,
    k: 2,
    runFn: ({ card }) => (passes[card.id].shift() ? { pass: true, tier: 0, attempt: 1 } : { pass: false, stopped: 'max-attempts' }),
    configFn: () => fixtureConfig({ tiers: [tier('good')] }),
    planFn: null,
    versionFn: () => null,
    log: (m) => lines.push(m),
  });
  const out = lines.join('\n');
  assert.match(out, /^bench: totals: 2 cards, 4 trials: pass@1 75% \(3\/4\), pass\^2 50% \(1\/2 cards\)/m);
  assert.match(out, /^bench: vs bench old \(2026-12-01\): pass@1 100% → 75% \(-25 pts\), pass\^2 2 → 1 of 2 cards$/m);
  assert.match(out, /^bench: regressed \(pass\^2 → fail\): T-2$/m);
  assert.deepEqual(r.regressed, ['T-2']);
  assert.equal(r.exitCode, 1, 'a regression fails the bench');

  // The next run compares with this one, and with no regression exits 0.
  const again = await bench({
    cards,
    k: 2,
    runFn: () => ({ pass: true, tier: 0, attempt: 1 }),
    configFn: () => fixtureConfig({ tiers: [tier('good')] }),
    planFn: null,
    versionFn: () => null,
    log: (m) => lines.push(m),
  });
  assert.equal(again.exitCode, 0);
  assert.deepEqual(again.regressed, []);
  assert.match(lines.at(-1), /no card went from pass to fail/);
  assert.match(lines.join('\n'), new RegExp(`vs bench ${r.bench} `));
});

test('REQ-BENCH-7 bench waits out a plan limit as keel chain does, stops after 4 waits, and never spends the Codex reserve', async () => {
  const { dir, base } = fixtureRepo();
  const cards = cardsFile([entry('T-1', dir, base)]);
  const now = Date.parse('2026-12-07T10:00:00Z');
  const resetsAt = now / 1000 + 3600;
  const over = { exec: { week: { used: 99, resetsAt } } };
  const config = () => fixtureConfig({ tiers: [tier('good')] });

  // Over the limit once: wait until the reset plus 2 minutes, then build.
  const plans = [over, { exec: { week: { used: 10, resetsAt } } }];
  const waits = [];
  const ran = [];
  const lines = [];
  const r = await bench({
    cards,
    k: 1,
    runFn: (o) => {
      ran.push(o);
      return { pass: true, tier: 0, attempt: 1 };
    },
    configFn: config,
    planFn: () => plans.shift(),
    sleep: async (ms) => waits.push(ms),
    now: () => now,
    versionFn: () => null,
    log: (m) => lines.push(m),
  });
  assert.deepEqual(waits, [3600_000 + 120_000]);
  assert.equal(ran.length, 1);
  assert.equal(r.exitCode, 0);
  assert.match(lines.join('\n'), /plan limit; waiting until .* \(wait 1 of 4\)/);

  // Still over after 4 waits: stop with exit 3 and record nothing for the card.
  const stopWaits = [];
  const stopped = await bench({
    cards,
    k: 1,
    runFn: () => assert.fail('no run while every provider is reserved'),
    configFn: config,
    planFn: () => over,
    sleep: async (ms) => stopWaits.push(ms),
    now: () => now,
    versionFn: () => null,
    log: quiet,
  });
  assert.equal(stopWaits.length, 4);
  assert.equal(stopped.exitCode, 3);
  assert.equal(stopped.stopped, 'quota');
  assert.deepEqual(stopped.rows, []);

  // A run that stops for quota is run again after the wait, as a chain card is.
  const results = [
    { pass: false, stopped: 'quota', failure: 'every tier is on a provider over its plan window' },
    { pass: true, tier: 0, attempt: 1 },
  ];
  const quotaWaits = [];
  const retried = await bench({
    cards,
    k: 1,
    runFn: () => results.shift(),
    configFn: config,
    planFn: () => ({}),
    sleep: async (ms) => quotaWaits.push(ms),
    now: () => now,
    versionFn: () => null,
    log: quiet,
  });
  assert.deepEqual(quotaWaits, [30 * 60_000], 'no reset named: wait 30 minutes');
  assert.equal(retried.rows[0].passes, 1);

  // Codex over its last-resort reserve: the run gets it as reserved, so no tier on it is used.
  const reserved = [];
  await bench({
    cards,
    k: 1,
    runFn: (o) => {
      reserved.push(o.reserved);
      return { pass: true, tier: 0, attempt: 1 };
    },
    configFn: () => fixtureConfig({ tiers: [tier('good'), tier('good', 'codex')], lastResort: ['codex'] }),
    planFn: () => ({ codex: { week: { used: 60, resetsAt } } }),
    sleep: noSleep,
    now: () => now,
    versionFn: () => null,
    log: quiet,
  });
  assert.equal(reserved.length, 1);
  assert.match(reserved[0].get('codex'), /week 60% ≥ 50%/);
});

test('REQ-BENCH-8 --dry-run checks every base commit and card text and spends nothing', () => {
  const { dir, base } = fixtureRepo();
  const missing = 'deadbeef'.repeat(5);
  const cards = cardsFile([
    entry('T-1', dir, base),
    entry('T-2', dir, missing, { head: base }),
    entry('T-3', dir, base, { card: '# T-3: no header\n\n## Requirements\n- x\n' }),
  ]);
  const before = refsOf(dir);
  const lines = [];
  const r = benchDryRun({ cards, log: (m) => lines.push(m) });
  assert.equal(r.ok, false);
  const out = lines.join('\n');
  assert.match(out, new RegExp(`T-2: base commit ${missing} not found: missing from ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(out, /T-3: card T-3\.md: no header lines/);
  assert.match(out, /^bench: dry run: 1 of 3 cards ready; 2 problems$/m);
  assert.doesNotMatch(out, /T-1:/, 'a good card has no problem line');
  assert.ok(!existsSync(process.env.KEEL_FAKE_LOG), 'no worker ran');
  assert.deepEqual(readLedger(), [], 'nothing was spent');
  assert.deepEqual(refsOf(dir), before, 'nothing was pushed');

  const good = benchDryRun({ cards: cards.slice(0, 1), log: quiet });
  assert.equal(good.ok, true);
});

test("REQ-BENCH-5 keel bench --repo reads that repo's bench/cards.json, prints totals to stdout, and pushes nothing", () => {
  const { dir } = fixtureRepo();
  const origin = tmp('keel-bench-origin-');
  g(origin, 'init', '-q', '--bare');
  const keelJson = (mode) =>
    JSON.stringify({
      checks: { test: FIXTURE_TEST },
      testCommand: FIXTURE_TEST,
      review: false,
      tiers: [{ provider: 'exec', model: `exec-${mode}`, effort: 'low', command: ['node', FAKE, mode], family: 'exec' }],
    });
  const base = commit(dir, { 'keel.json': keelJson('good') }, 'chore: keel config');
  // A relative repo is the repo the list is in; the card may be a file there; a ref names the base.
  commit(dir, {
    'cards/T-2.md': cardText('T-2'),
    'bench/cards.json': JSON.stringify({
      cards: [
        { id: 'T-1', repo: '.', base, head: base, card: cardText('T-1') },
        { id: 'T-2', repo: '.', base: 'HEAD~1', head: base, card: 'cards/T-2.md' },
      ],
    }),
  });
  g(dir, 'remote', 'add', 'origin', origin);
  g(dir, 'push', '-q', 'origin', 'main');
  const pushed = refsOf(origin);
  const cli = (...args) => spawnSync(process.execPath, [KEEL, 'bench', '--repo', dir, ...args], { encoding: 'utf8', env: process.env });

  const dry = cli('--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry run: 2 of 2 cards ready; 0 problems/);

  const r = cli('--k', '2');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /totals: 2 cards, 4 trials: pass@1 100% \(4\/4\), pass\^2 100% \(2\/2 cards\)/);
  const rows = readFileSync(benchResultsFile(), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    rows.map((row) => [row.card, row['pass@1'], row['pass^k'], row.base]),
    [
      ['T-1', 1, 1, base],
      ['T-2', 1, 1, base],
    ],
  );
  assert.deepEqual(refsOf(origin), pushed, 'nothing is pushed to origin');
  assert.deepEqual(
    refsOf(dir).filter((ref) => ref.includes('keel/')),
    [],
    'no keel/ branch in the listed repo',
  );
});

test('REQ-BENCH-6 an earlier row that names its facts run, id, pass^k and pass@1 is still compared', async () => {
  const { dir, base } = fixtureRepo();
  const cards = cardsFile([entry('T-2', dir, base)]);
  writeFileSync(
    benchResultsFile(),
    `${JSON.stringify({ run: 'hand', at: '2026-12-01T00:00:00.000Z', id: 'T-2', k: 2, 'pass@1': 1, 'pass^k': 1 })}\n`,
  );
  const lines = [];
  const r = await bench({
    cards,
    k: 2,
    runFn: () => ({ pass: false, stopped: 'max-attempts' }),
    configFn: () => fixtureConfig({ tiers: [tier('good')] }),
    planFn: null,
    versionFn: () => null,
    log: quiet,
    out: (m) => lines.push(m),
  });
  assert.deepEqual(r.regressed, ['T-2']);
  assert.match(lines.join('\n'), /vs bench hand \(2026-12-01\): pass@1 100% → 0% \(-100 pts\), pass\^2 1 → 0 of 1 card$/m);
});

test('REQ-BENCH-5 the bench state dir replaces a shared link that points elsewhere and refuses a real file in its place', async () => {
  const { dir, base } = fixtureRepo();
  const cards = cardsFile([entry('T-1', dir, base)]);
  const real = stateDir();
  const trialState = benchStateDir(real);
  mkdirSync(trialState, { recursive: true });
  symlinkSync(join(tmp('keel-old-state-'), 'locks'), join(trialState, 'locks'));
  const opts = {
    cards,
    k: 1,
    runFn: () => ({ pass: true, tier: 0, attempt: 1 }),
    configFn: () => fixtureConfig({ tiers: [tier('good')] }),
    planFn: null,
    versionFn: () => null,
    log: quiet,
  };
  await bench(opts);
  assert.equal(readlinkSync(join(trialState, 'locks')), join(real, 'locks'), 'the stale link now points at the real locks');

  rmSync(join(trialState, 'plan.json'));
  writeFileSync(join(trialState, 'plan.json'), '{}');
  await assert.rejects(bench(opts), /bench state .*plan\.json must be a symlink to .*plan\.json; move it away/);
  assert.equal(process.env.KEEL_STATE_DIR, real);
});
