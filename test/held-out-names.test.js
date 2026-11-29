// REQ-RUN-46 (46c, 46d; card BUI-2275): the defect check reads failing held-out test names from the full output, not
// the stored 2,000-character tail, and reads Playwright's closing summary, so long real-sized failures still reach it.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { failingTests, gate } from '../src/gate.js';
import { readLedger } from '../src/ledger.js';
import { run } from '../src/run.js';
import { FIXED_SRC, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp, write } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const NAMES = Array.from({ length: 40 }, (_, i) => `REQ-ADD-1 adds case ${i + 1}`);

// A held-out test that prints 40 node:test failures, each `✖ <name>` line followed by a 200-line stack, as a long
// real failure does: every name sits far before the last 2,000 characters.
const LONG_FAILURE = [
  `const names = ${JSON.stringify(NAMES)};`,
  'const lines = [];',
  'for (const name of names) {',
  '  lines.push(`✖ ${name} (3.1ms)`);',
  '  for (let j = 0; j < 200; j++) lines.push(`    at frame${j} (file:///repo/test/held.test.js:${j}:7)`);',
  '}',
  "lines.push('ℹ tests 40', 'ℹ fail 40');",
  "console.log(lines.join('\\n'));",
  'process.exitCode = 1;',
  '',
].join('\n');

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = `${tmp('keel-log-')}/calls.jsonl`;
});

test('REQ-RUN-46 (46c) a held-out failure on head records every failing test name from the full output, not the tail', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC });
  const held = tmp('keel-held-');
  write(held, { 'test/held.test.js': LONG_FAILURE });
  const r = gate({ repo: dir, base, card: parseCard(`# T-1: test card\nkind: bug\nsize: M\nheldOut: ${held}\n`), config: fixtureConfig() });
  const result = r.results.find((x) => x.name === 'held-out');
  assert.deepEqual(
    result.problems.map((p) => p.rule),
    ['held-out-fails-on-head'],
  );
  assert.deepEqual(failingTests(result.privateOutput), [], 'the stored tail holds no name: the reason for this rule');
  assert.deepEqual(result.failing, NAMES);
});

test('REQ-RUN-46 (46d) a Playwright summary line after `<n> failed` names a failing test by its title', () => {
  const out = [
    'Running 6 tests using 2 workers',
    '',
    '  1) [chromium] › tests/hud.spec.ts:12:5 › hud › shows the grade ──────────',
    '    Error: expect(received).toBe(expected)',
    '  [chromium] › tests/stray.spec.ts:1:1 › not in a failed list',
    '',
    '  4 failed',
    '    [chromium] › tests/hud.spec.ts:12:5 › hud › shows the grade',
    '    [firefox] › tests/hud.spec.ts:12:5 › hud › shows the grade',
    '    [chromium] › tests/duel.spec.ts:8:3 › plays a full bot duel',
    '    [firefox] › tests/duel.spec.ts:8:3 › plays a full bot duel',
    '  1 flaky',
    '    [chromium] › tests/flaky.spec.ts:3:1 › passes on retry',
    '  1 passed (12.3s)',
  ].join('\n');
  assert.deepEqual(failingTests(out), ['hud › shows the grade', 'plays a full bot duel']);
  assert.deepEqual(failingTests('  0 passed\n    [chromium] › tests/a.spec.ts:1:1 › a title'), [], 'only after a failed line');
});

test('REQ-RUN-46 (46c) a run whose long held-out failure repeats on two builds reaches the defect check', () => {
  const { dir } = fixtureRepo();
  const author = {
    provider: 'exec',
    model: 'exec-author',
    effort: 'high',
    command: [
      'node',
      '-e',
      `const fs = require('fs');
fs.mkdirSync('test', { recursive: true });
fs.writeFileSync('test/held.test.js', ${JSON.stringify(LONG_FAILURE)});
console.log(JSON.stringify({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));`,
    ],
  };
  const builder = (name) => ({ provider: 'exec', model: name, effort: 'low', command: ['node', FAKE, 'good'] });
  const judge = {
    provider: 'exec',
    family: 'judge',
    model: 'exec-judge',
    effort: 'high',
    command: ['node', FAKE, 'say:VALID: the build misses it'],
  };
  const r = run({
    repo: dir,
    card: parseCard('# T-7: fix add\nkind: bug\nsize: M\n\n## Requirements\n- REQ-ADD-1: add(a, b) shall return a + b.\n'),
    config: fixtureConfig({ tiers: [builder('b0'), builder('b1'), author, judge], heldOutAuthorTier: 2, maxAttempts: 2 }),
  });
  assert.equal(r.stopped, 'max-attempts');
  const rows = readLedger().filter((x) => x.role === undefined);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].heldOutValid, { by: 'exec/exec-judge/high', reason: 'the build misses it' });
});
