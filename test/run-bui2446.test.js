import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { prBody, run } from '../src/run.js';
import { BUGGY, FIXTURE_TEST, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const card = (id = 'T-2446', size = 'S') =>
  parseCard(`# ${id}: fix add\nkind: bug\nsize: ${size}\n\n## Requirements\n- REQ-ADD-1: add(a, b) shall return a + b.\n`);
const FIX = 'export const add = (a, b) => a + b;\n';
const REGRESSION = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(2, 3), 5);\n";

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
});

// A base lockfile whose registry entry is verified by `npm ci`; the stripped one drops its integrity (REQ-GATE-54).
const entry = { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz', integrity: 'sha512-AAAA' };
const lock = (pkg) => `${JSON.stringify({ name: 'x', lockfileVersion: 3, packages: { '': {}, 'node_modules/left-pad': pkg } }, null, 2)}\n`;
const LOCK = lock(entry);
const STRIPPED = lock({ version: entry.version });

/**
 * An exec tier that plays `steps` in order, one per call: each step writes its files. It logs every prompt to `log`
 * and prints a priced result.
 */
function stepped(steps, log) {
  const dir = tmp('keel-steps-');
  const script = join(dir, 'worker.cjs');
  writeFileSync(
    script,
    `const fs = require('fs');
const counter = ${JSON.stringify(join(dir, 'n'))};
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
fs.writeFileSync(counter, String(n + 1));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(fs.readFileSync(0, 'utf8')) + '\\n');
const step = ${JSON.stringify(steps)}[n] ?? {};
for (const [p, text] of Object.entries(step)) { fs.mkdirSync(require('path').dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 1 } }));
`,
  );
  return { provider: 'exec', model: 'm', effort: 'high', command: ['node', script] };
}
const prompts = (log) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []);

test('REQ-RUN-32 a stripped package-lock.json gets one corrective turn on the same tier, with the lockfile repair line, before any escalation', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, 'package-lock.json': LOCK });
  const log = join(tmp('keel-prompts-'), 'prompts.jsonl');
  const builder = stepped(
    [{ 'src/add.js': FIX, 'test/add.test.js': REGRESSION, 'package-lock.json': STRIPPED }, { 'package-lock.json': LOCK }],
    log,
  );
  const strong = { provider: 'exec', model: 'strong', effort: 'high', command: ['node', FAKE, 'good'] };
  const lines = [];
  const r = run({
    repo: dir,
    card: card(),
    config: fixtureConfig({ tiers: [builder, strong], learnStart: false }),
    log: (l) => lines.push(l),
  });
  assert.equal(r.pass, true, `${r.failure ?? ''}\n${lines.join('\n')}`);
  assert.equal(r.tier, 0, 'no escalation');
  assert.equal(r.attempt, 1, 'the corrective turn is part of attempt 1');
  const [, fix] = prompts(log);
  assert.equal(prompts(log).length, 2);
  assert.match(fix, /lockfile-integrity: node_modules\/left-pad/);
  assert.ok(fix.includes(`git checkout ${base} -- package-lock.json`), fix);
  assert.match(fix, /do not delete and regenerate the lockfile/);
  const rows = readLedger().filter((x) => x.card === 'T-2446');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].corrective, { rules: ['lockfile-integrity'], paths: ['node_modules/left-pad'] });
  assert.equal(rows[0].cost, 0.02, 'both turns are priced into the attempt');
});

const LOADED = { 'test/loaded.test.js': "import assert from 'node:assert';\nassert.ok(!process.env.KEEL_FULL, 'fails under load');\n" };
const RETRIED = 'load-flaky-retried: test/loaded.test.js failed in the full run, passed alone and on one more full run';

test('REQ-RUN-93 the PR body marks a stage that passed on the REQ-GATE-80 load-flaky retry, naming its files', () => {
  const receipt = {
    head: 'h',
    base: 'b',
    results: [
      { name: 'test', pass: true, problems: [], flakyRetry: { files: ['test/loaded.test.js'] } },
      { name: 'lint', pass: true, problems: [] },
    ],
  };
  const body = prBody({ card: card(), receipt, tier: { index: 0, provider: 'exec', model: 'm', effort: 'low' }, attempt: 1, cost: 0.01 });
  assert.ok(body.includes(`| test | pass (${RETRIED}) |`), body);
  assert.match(body, /\| lint \| pass \| +\|/, 'a plain pass has no mark');
});

test('REQ-RUN-93 a keel run attempt whose test stage passed on the load-flaky retry records it on its ledger row and in the log', () => {
  const { dir } = fixtureRepo({ ...BUGGY, ...LOADED });
  // The full suite runs under load (KEEL_FULL) for the first two head runs, so the REQ-GATE-80 third run passes.
  const runs = join(tmp('keel-runs-'), 'runs');
  const command =
    `if grep -q 'a + b' src/add.js; then echo head >> '${runs}'; else echo base >> '${runs}'; fi; ` +
    `if [ "$(grep -c head '${runs}')" -le 2 ]; then export KEEL_FULL=1; fi; ${FIXTURE_TEST}`;
  const config = fixtureConfig({
    tiers: [{ provider: 'exec', model: 'good', effort: 'low', command: ['node', FAKE, 'good'] }],
    checks: { test: command },
    testCommand: command,
    testFilesCommand: 'for f in {files}; do node "$f" || exit 1; done',
    learnStart: false,
  });
  const lines = [];
  const r = run({ repo: dir, card: card(), config, log: (l) => lines.push(l) });
  assert.equal(r.pass, true, `${r.failure ?? ''}\n${lines.join('\n')}`);
  assert.deepEqual(r.receipt.results.find((s) => s.name === 'test').flakyRetry, { files: ['test/loaded.test.js'] });
  const [row] = readLedger().filter((x) => x.card === 'T-2446');
  assert.deepEqual(row.flakyRetry, [{ stage: 'test', files: ['test/loaded.test.js'] }]);
  assert.equal(row.flaky, undefined, 'a load-flaky retry is not the REQ-RUN-34 flaky mark');
  assert.ok(
    lines.some((l) => l.includes(`test (${RETRIED})`)),
    lines.join('\n'),
  );
});

// The last `errors` entry Claude Code 2.1.337 adds when auto mode could not check an action (REQ-RUN-91).
const UNCHECKED =
  'Auto mode could not check some actions Claude tried, so they did not run: Bash. To run them, try again or use another permission mode. [auto_mode_unchecked]';
const HELD = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(1, 1), 2);\n";

test('REQ-RUN-91 a held-out author turn that ends unchecked has its tests checked like an ok one, and its row has unchecked: true', () => {
  const { dir } = fixtureRepo();
  const author = {
    provider: 'exec',
    model: 'author',
    effort: 'high',
    command: [
      'node',
      '-e',
      `const fs = require('fs');
fs.readFileSync(0, 'utf8');
fs.mkdirSync('test', { recursive: true });
fs.writeFileSync('test/held.test.js', ${JSON.stringify(HELD)});
console.log(JSON.stringify({ is_error: true, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 }, result: 'done', errors: [${JSON.stringify(UNCHECKED)}] }));
process.exit(1);`,
    ],
  };
  const builder = { provider: 'exec', model: 'good', effort: 'low', command: ['node', FAKE, 'good'] };
  const lines = [];
  const r = run({
    repo: dir,
    card: card('T-2446', 'M'),
    config: fixtureConfig({ tiers: [builder, author], heldOutAuthorTier: 1 }),
    log: (l) => lines.push(l),
  });
  assert.equal(r.pass, true, `${r.failure ?? ''}\n${lines.join('\n')}`);
  assert.equal(r.receipt.results.find((s) => s.name === 'held-out').pass, true);
  const authored = readLedger().find((x) => x.role === 'held-out-author');
  assert.equal(authored.unchecked, true);
  assert.equal(authored.workerStatus, 'ok');
  assert.ok(
    lines.some((l) => /^held-out author: auto mode could not check some worker actions/.test(l)),
    lines.join('\n'),
  );
});

test('REQ-RUN-91 an unchecked held-out author turn whose tests prove nothing still stops the run', () => {
  const { dir } = fixtureRepo();
  const author = {
    provider: 'exec',
    model: 'author',
    effort: 'high',
    command: [
      'node',
      '-e',
      `const fs = require('fs');
fs.readFileSync(0, 'utf8');
fs.mkdirSync('test', { recursive: true });
fs.writeFileSync('test/held.test.js', "import assert from 'node:assert';\\nassert.ok(true);\\n");
console.log(JSON.stringify({ is_error: true, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 }, result: 'done', errors: [${JSON.stringify(UNCHECKED)}] }));
process.exit(1);`,
    ],
  };
  const builder = { provider: 'exec', model: 'good', effort: 'low', command: ['node', FAKE, 'good'] };
  const r = run({ repo: dir, card: card('T-2446', 'M'), config: fixtureConfig({ tiers: [builder, author], heldOutAuthorTier: 1 }) });
  assert.equal(r.pass, false);
  assert.equal(r.stopped, 'held-out-author');
  assert.match(r.failure, /pass on base/);
});
