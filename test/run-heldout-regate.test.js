// REQ-RUN-46 (46e, 46f; card BUI-2331): after Keel replaces defective held-out tests, it gates the current head against
// the new set before it starts another builder or stops. The defect check needs two builds that fail the same held-out
// test, so `maxAttempts: 2` puts the replacement on the last attempt.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { run } from '../src/run.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const REASON = 'it asserts add(1,1) is 3';
let logFile;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  logFile = join(tmp('keel-log-'), 'calls.jsonl');
  process.env.KEEL_FAKE_LOG = logFile;
});

// The first set no build can pass: it names the same failing test every run.
const BAD = [
  "import { add } from '../src/add.js';",
  "if (add(1, 1) !== 3) { console.log('not ok 1 - REQ-ADD-1 adds one and one'); throw new Error('held-out failed'); }",
  '',
].join('\n');
// A replacement the correct head passes, and one it fails; both fail on base, so Keel keeps them (REQ-RUN-17).
const PASSES = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(1, 1), 2);\n";
const FAILS = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(2, 2), 5);\n";

/** The author tier: writes BAD, or `replacement` once the prompt names the defect reason. */
const author = (replacement) => ({
  provider: 'exec',
  model: 'exec-author',
  effort: 'high',
  command: [
    'node',
    '-e',
    `const fs = require('fs');
const p = fs.readFileSync(0, 'utf8');
fs.mkdirSync('test', { recursive: true });
fs.writeFileSync('test/held.test.js', p.includes(${JSON.stringify(REASON)}) ? ${JSON.stringify(replacement)} : ${JSON.stringify(BAD)});
console.log(JSON.stringify({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));`,
  ],
});
const builder = (name) => ({ provider: 'exec', model: name, effort: 'low', command: ['node', FAKE, 'good'] });
const judge = { provider: 'exec', family: 'judge', model: 'exec-judge', effort: 'high', command: ['node', FAKE, `say:DEFECT: ${REASON}`] };
const card = () => parseCard('# T-7: fix add\nkind: bug\nsize: M\n\n## Requirements\n- REQ-ADD-1: add(a, b) shall return a + b.\n');
const config = (replacement, maxAttempts) =>
  fixtureConfig({
    tiers: [builder('b0'), builder('b1'), builder('b2'), author(replacement), judge],
    heldOutAuthorTier: 3,
    maxAttempts,
  });
const builds = () =>
  existsSync(logFile)
    ? readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((c) => c.prompt.startsWith('You are the builder'))
    : [];
const attemptRows = () => readLedger().filter((r) => r.role === undefined);

test('REQ-RUN-46 (46e) a replacement on the last attempt gates the current head against the new set and passes on it', () => {
  const lines = [];
  const r = run({ repo: fixtureRepo().dir, card: card(), config: config(PASSES, 2), log: (l) => lines.push(l) });
  assert.equal(r.pass, true, `${r.stopped}: ${r.failure}`);
  assert.equal(r.attempt, 2);
  assert.equal(r.tier, 1);
  assert.equal(builds().length, 2, 'no builder runs after the replacement');
  const rows = attemptRows();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].heldOutDefect.reason, REASON);
  assert.deepEqual(rows[1].heldOutRegate, { head: r.receipt.head, pass: true });
  assert.equal(rows[1].gatePass, true);
  assert.equal(rows[1].head, r.receipt.head);
  assert.ok(
    lines.some((l) => l.startsWith(`gating ${r.receipt.head} against the new held-out tests`)),
    lines.join('\n'),
  );
});

test('REQ-RUN-46 (46f) a replacement on the last attempt that the head fails stops max-attempts, and the row records the gate', () => {
  const r = run({ repo: fixtureRepo().dir, card: card(), config: config(FAILS, 2) });
  assert.equal(r.pass, false);
  assert.equal(r.stopped, 'max-attempts');
  assert.equal(builds().length, 2);
  const rows = attemptRows();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].heldOutDefect.reason, REASON);
  assert.equal(rows[1].heldOutRegate.pass, false);
  assert.match(rows[1].heldOutRegate.head, /^[0-9a-f]{40}$/);
  assert.equal(rows[1].heldOutRegate.head, rows[1].head);
  assert.equal(rows[1].gatePass, false);
});

test('REQ-RUN-46 (46e) with review on, the row adds the gate review spend to the defect check spend', () => {
  // One cross-family tier answers the defect question and reviews: each call costs 0.01 (fake-worker `say:`).
  const both = {
    ...judge,
    command: [
      'node',
      '-e',
      `const p = require('fs').readFileSync(0, 'utf8');
const mode = p.includes('DEFECT: <why>') ? ${JSON.stringify(`say:DEFECT: ${REASON}`)} : 'say:VERDICT: pass';
const r = require('child_process').spawnSync(process.execPath, [${JSON.stringify(FAKE)}, mode], { input: p, stdio: ['pipe', 'inherit', 'inherit'] });
process.exit(r.status);`,
    ],
  };
  const tiers = [builder('b0'), builder('b1'), author(PASSES), both];
  const r = run({
    repo: fixtureRepo().dir,
    card: card(),
    config: fixtureConfig({ tiers, heldOutAuthorTier: 2, maxAttempts: 2, review: true }),
  });
  assert.equal(r.pass, true, `${r.stopped}: ${r.failure}`);
  const [, row] = attemptRows();
  assert.equal(row.heldOutRegate.pass, true);
  assert.equal(row.reviewCost, 0.02, 'the defect check and the gate review');
  assert.equal(row.reviewer, 'exec/exec-judge/high');
  assert.equal(row.reviewUnpriced, false);
});

test('REQ-RUN-46 (46e) a replacement the head fails before the last attempt still builds again on the same tier', () => {
  const r = run({ repo: fixtureRepo().dir, card: card(), config: config(FAILS, 3) });
  assert.equal(r.stopped, 'max-attempts');
  assert.deepEqual(
    attemptRows().map((x) => x.tier),
    [0, 1, 1],
  );
  assert.equal(attemptRows()[1].heldOutRegate.pass, false);
  assert.equal(attemptRows()[2].heldOutRegate, undefined, 'one gate per replacement');
});
