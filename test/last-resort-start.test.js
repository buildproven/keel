import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { run, startReserved } from '../src/run.js';
import { fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
/** One tier that plays `modes` in order, one per worker call (fake-worker `script`). */
const scripted = (modes, model, over = {}) => {
  const file = join(tmp('keel-script-'), 'script.json');
  writeFileSync(file, JSON.stringify(modes));
  return { provider: 'exec', model, effort: 'high', command: ['node', FAKE, 'script', file], ...over };
};
// Two Claude tiers (the provider the plan reserve holds back) and a Codex tier, matched by family as REQ-RUN-52 does.
const ladder = () => [
  scripted(['good'], 'sonnet', { provider: 'claude' }),
  scripted(['good'], 'opus', { provider: 'claude' }),
  scripted(['good'], 'gpt', { family: 'codex' }),
];
const card = parseCard('# T-70: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const CLAUDE_RESERVED = new Map([['claude', 'week 44% ≥ 25%']]);
const config = (over = {}) => fixtureConfig({ tiers: ladder(), learnStart: false, heldOutRequired: [], ...over });

let logFile;
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  logFile = join(tmp('keel-log-'), 'calls.jsonl');
  process.env.KEEL_FAKE_LOG = logFile;
});
const calls = () =>
  existsSync(logFile)
    ? readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];

test('REQ-PLAN-10 with every tier off lastResort reserved, keel run starts no worker and stops as quota', () => {
  const { dir } = fixtureRepo();
  const log = [];
  const r = run({ repo: dir, card, config: config({ lastResort: ['codex'] }), reserved: CLAUDE_RESERVED, log: (m) => log.push(m) });
  assert.equal(r.pass, false);
  assert.equal(r.stopped, 'quota', r.failure);
  assert.equal(calls().length, 0, 'no worker starts');
  assert.equal(r.worktree, null);
  assert.match(r.failure, /claude week 44% ≥ 25%/, 'the failure names the reserved window');
  assert.match(r.failure, /last-resort provider .*is not used to start a card/);
  assert.equal(g(dir, 'branch', '--list', r.branch), '', 'the branch the run made is removed');
  assert.doesNotMatch(g(dir, 'worktree', 'list'), /T-70/, 'the worktree the run made is removed');
  assert.match(log.join('\n'), /tier 2 skipped: codex is a last resort/);
});

test('REQ-PLAN-10 the stop comes before the held-out author, so a card that needs held-out tests spends nothing on Codex', () => {
  const { dir } = fixtureRepo();
  const log = [];
  const held = config({ lastResort: ['codex'], heldOutRequired: ['S'], heldOutAuthorTier: 2 });
  const r = run({ repo: dir, card, config: held, reserved: CLAUDE_RESERVED, log: (m) => log.push(m) });
  assert.equal(r.stopped, 'quota', r.failure);
  assert.equal(calls().length, 0, 'no worker starts');
  assert.doesNotMatch(log.join('\n'), /^held-out author/m);
  assert.equal(g(dir, 'branch', '--list', r.branch), '');
});

test('REQ-PLAN-10 with lastResort empty, the same reserve starts the card on the Codex tier as before', () => {
  const { dir } = fixtureRepo();
  const r = run({ repo: dir, card, config: config({ lastResort: [] }), reserved: CLAUDE_RESERVED });
  assert.equal(r.pass, true, r.failure);
  assert.deepEqual(
    calls().map((c) => c.env.model),
    ['gpt'],
  );
});

test('REQ-PLAN-10 a failed Claude attempt still escalates to the last-resort tier', () => {
  const { dir } = fixtureRepo();
  const tiers = [
    scripted(['crash'], 'sonnet', { family: 'claude' }),
    scripted(['crash'], 'opus', { family: 'claude' }),
    scripted(['good'], 'gpt', { family: 'codex' }),
  ];
  const r = run({ repo: dir, card, config: config({ tiers, lastResort: ['codex'] }) });
  assert.equal(r.pass, true, r.failure);
  assert.deepEqual(
    calls().map((c) => c.env.model),
    ['sonnet', 'opus', 'gpt'],
  );
});

test('REQ-PLAN-10 a card whose rule tier is the last-resort tier still starts on it', () => {
  const tiers = [{ provider: 'claude' }, { provider: 'claude' }, { provider: 'codex' }];
  const start = (tier, reserved, last = ['codex']) => startReserved(tiers, tier, tier, reserved, () => {}, last);
  assert.equal(start(2, CLAUDE_RESERVED), 2);
  assert.equal(start(2, new Map()), 2);
  // A rule tier below it: the last-resort tier is no start tier, unless lastResort is empty.
  assert.equal(start(0, CLAUDE_RESERVED), null);
  assert.equal(start(0, CLAUDE_RESERVED, []), 2);
  assert.equal(start(0, new Map()), 0);
});
