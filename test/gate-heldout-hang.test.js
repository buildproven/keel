// REQ-GATE-112, REQ-RUN-97, REQ-RUN-98 (card BUI-2843): a held-out test that passes on head but spins on base is stopped
// at a limit taken from the head run and named `held-out-hangs-on-base`; the author prompt asks for a step limit on each
// loop, and `keel run`'s own base checks of authored tests are bounded too.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { gate, heldOutAuthorLimitSec, heldOutBaseLimitSec } from '../src/gate.js';
import { authorPrompt, run } from '../src/run.js';
import { FIXED_SRC, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp, write } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
});

// Ends on head (add is a + b); on base (a - b) add(n, 1) is never n + 1, so the loop never ends.
const SPINS_ON_BASE = ["import { add } from '../src/add.js';", 'let n = 0;', 'while (add(n, 1) !== n + 1) n++;', ''].join('\n');
const FAILS_ON_BASE = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(4, 4), 8);\n";

function gateWith(heldFile, over = {}) {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC });
  const held = tmp('keel-held-');
  write(held, { 'test/held.test.js': heldFile });
  const card = parseCard(`# T-1: test card\nkind: bug\nsize: M\nheldOut: ${held}\n`);
  const r = gate({ repo: dir, base, card, config: fixtureConfig(over) });
  return r.results.find((x) => x.name === 'held-out');
}

test('REQ-GATE-112 the base limit is the larger of 120 s and 5 times the head run, never past testTimeoutSec', () => {
  const config = (testTimeoutSec) => ({ ...fixtureConfig(), testTimeoutSec });
  assert.equal(heldOutBaseLimitSec(1000, config(3600)), 120, 'a fast head run keeps the 120 s floor');
  assert.equal(heldOutBaseLimitSec(60_000, config(3600)), 300, 'a 60 s head run gives 300 s');
  assert.equal(heldOutBaseLimitSec(30_100, config(3600)), 151, 'part of a second rounds up');
  assert.equal(heldOutBaseLimitSec(900_000, config(3600)), 3600, 'testTimeoutSec caps the limit');
  assert.equal(heldOutBaseLimitSec(1000, config(60)), 60, 'testTimeoutSec below the floor caps it too');
});

test('REQ-GATE-112 a held-out test that passes on head and spins on base fails held-out-hangs-on-base within the limit', () => {
  const start = Date.now();
  const result = gateWith(SPINS_ON_BASE, { testTimeoutSec: 4 });
  const sec = (Date.now() - start) / 1000;
  assert.equal(result.pass, false);
  assert.deepEqual(
    result.problems.map((p) => p.rule),
    ['held-out-hangs-on-base'],
  );
  assert.match(result.problems[0].detail, /a loop waits for a state base never reaches/);
  assert.match(result.problems[0].detail, /stopped at 4 s/, 'the detail names the limit');
  assert.doesNotMatch(result.problems[0].detail, /held\.test\.js/, 'the detail names no held-out file (REQ-GATE-10)');
  assert.ok(sec < 25, `the whole gate ended in ${sec} s, not at a test timeout`);
});

test('REQ-GATE-112 a held-out test that fails normally on base still passes the stage', () => {
  const result = gateWith(FAILS_ON_BASE);
  assert.equal(result.pass, true, JSON.stringify(result.problems));
});

test('REQ-RUN-97 the held-out author prompt says each loop needs a step limit', () => {
  const prompt = authorPrompt({ id: 'T-1', paths: ['test/**'], text: '# T-1: x\n' });
  assert.match(prompt, /loop/i);
  assert.match(prompt, /step limit/);
});

test('REQ-RUN-98 the author base check runs to the smaller of 600 s and testTimeoutSec', () => {
  const config = (testTimeoutSec) => ({ ...fixtureConfig(), testTimeoutSec });
  assert.equal(heldOutAuthorLimitSec(config(3600)), 600, 'a 3600 s suite limit is cut to 600 s');
  assert.equal(heldOutAuthorLimitSec(config(300)), 300, 'a shorter testTimeoutSec is kept');
});

test('REQ-RUN-98 authored tests that spin on base stop the run held-out-author, naming the hang, within the limit', () => {
  const { dir } = fixtureRepo();
  const author = {
    provider: 'exec',
    model: 'exec-author',
    effort: 'high',
    command: [
      'node',
      '-e',
      `const fs = require('fs');
fs.readFileSync(0, 'utf8');
fs.mkdirSync('test', { recursive: true });
fs.writeFileSync('test/held.test.js', ${JSON.stringify(SPINS_ON_BASE)});
console.log(JSON.stringify({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));`,
    ],
  };
  const builder = { provider: 'exec', model: 'exec-good', effort: 'low', command: ['node', FAKE, 'good'] };
  const card = parseCard('# T-4: fix add\nkind: bug\nsize: M\n\n## Requirements\n- REQ-ADD-1: add(a, b) shall return a + b.\n');
  const start = Date.now();
  const r = run({ repo: dir, card, config: fixtureConfig({ tiers: [builder, author], heldOutAuthorTier: 1, testTimeoutSec: 3 }) });
  const sec = (Date.now() - start) / 1000;
  assert.equal(r.pass, false);
  assert.equal(r.stopped, 'held-out-author');
  assert.match(r.failure, /stopped at 3 s/, 'the failure names the limit');
  assert.match(r.failure, /a loop waits for a state base never reaches/);
  assert.ok(sec < 25, `the run ended in ${sec} s`);
});
