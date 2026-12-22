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
const REASON = 'the held-out test contradicts the card';
const BAD = [
  "import { add } from '../src/add.js';",
  'if (add(1, 1) !== 3) {',
  "  console.log('not ok 1 - test/held.test.js REQ-ADD-1 adds one and one');",
  "  console.log('trace '.repeat(1500));",
  '  process.exitCode = 1;',
  '}',
  '',
].join('\n');
const GOOD = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(1, 1), 2);\n";

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
});

const builder = (model) => ({ provider: 'exec', model, effort: 'low', command: ['node', FAKE, 'good'] });
const author = {
  provider: 'exec',
  model: 'author',
  effort: 'high',
  command: [
    'node',
    '-e',
    `const fs = require('fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.mkdirSync('test', { recursive: true });
fs.writeFileSync('test/held.test.js', prompt.includes(${JSON.stringify(REASON)}) ? ${JSON.stringify(GOOD)} : ${JSON.stringify(BAD)});
console.log(JSON.stringify({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));`,
  ],
};
const judge = {
  provider: 'exec',
  family: 'judge',
  model: 'judge',
  effort: 'high',
  command: ['node', FAKE, `say:DEFECT: ${REASON}`],
};

test('REQ-RUN-46 a fail mark before more than 2,000 output characters still triggers the held-out defect check', () => {
  const { dir } = fixtureRepo();
  const card = parseCard('# T-46: fix add\nkind: bug\nsize: M\n\n## Requirements\n- REQ-ADD-1: add(a, b) shall return a + b.\n');
  const config = fixtureConfig({
    tiers: [builder('b0'), builder('b1'), builder('b2'), author, judge],
    heldOutAuthorTier: 3,
    maxAttempts: 3,
    learnStart: false,
  });

  const result = run({ repo: dir, card, config });

  assert.equal(result.pass, true, result.failure);
  const defect = readLedger().find((row) => row.heldOutDefect)?.heldOutDefect;
  assert.deepEqual(defect, { by: 'exec/judge/high', reason: REASON });
  const calls = existsSync(process.env.KEEL_FAKE_LOG)
    ? readFileSync(process.env.KEEL_FAKE_LOG, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];
  assert.ok(
    calls.some((call) => call.prompt.includes('DEFECT: <why>')),
    'the defect judge ran',
  );
});
