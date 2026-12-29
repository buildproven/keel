import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { run } from '../src/run.js';
import { runWorker } from '../src/workers.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

// The last `errors` entry Claude Code 2.1.337 adds to a `-p` result when auto mode could not check an action
// (DESIGN REQ-RUN-91); the run then ends with `is_error: true` and exit 1.
const UNCHECKED =
  'Auto mode could not check some actions Claude tried, so they did not run: Bash. To run them, try again or use another permission mode. [auto_mode_unchecked]';
const OFF_SWITCH = 'CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR';
const REGRESSION = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(2, 3), 5);\n";
const NEG_TEST = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(-1, -1), -2);\n";

/**
 * A stub `claude` first on PATH. Its `--model` picks the behaviour: `fix` writes the fix and its regression test, `none`
 * edits nothing; the `unchecked-*` forms then print the 2.1.337 unchecked result and exit 1, `other-error` prints an
 * `is_error` result without the unchecked text and exits 1, the rest print a clean result. Each call logs whether the
 * off switch reached it.
 */
function stubClaude() {
  const bin = tmp('keel-bin-');
  const log = join(bin, 'calls');
  writeFileSync(
    join(bin, 'claude'),
    `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
const model = argv[argv.indexOf('--model') + 1];
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ model, offSwitch: process.env.${OFF_SWITCH} ?? null }) + '\\n');
// then-unchecked builds the fix cleanly, then ends its resumed findings turn unchecked after adding a test.
const findingsTurn = model === 'then-unchecked' && argv.includes('--resume');
if (findingsTurn) fs.writeFileSync('test/add-neg.test.js', ${JSON.stringify(NEG_TEST)});
if (model.endsWith('fix') || (model === 'then-unchecked' && !findingsTurn)) {
  fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
  fs.mkdirSync('test', { recursive: true });
  fs.writeFileSync('test/add.test.js', ${JSON.stringify(REGRESSION)});
}
const usage = { input_tokens: 10, output_tokens: 5 };
const base = { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, usage, session_id: 's-' + model };
if (model.startsWith('unchecked') || findingsTurn) {
  const denial = { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'npm test' }, auto_mode_unchecked: 'no_verdict' };
  // The model's own text may name a network error; the structured marker decides, not the text.
  console.log(JSON.stringify({ ...base, is_error: true, result: 'Done; fixed the ECONNRESET retry.', permission_denials: [denial], errors: [${JSON.stringify(UNCHECKED)}] }));
  process.stderr.write('Error: ' + ${JSON.stringify(UNCHECKED)} + '\\n');
  process.exit(1);
}
if (model === 'other-error') {
  console.log(JSON.stringify({ ...base, subtype: 'error_during_execution', is_error: true, result: '', errors: ['the model stopped'] }));
  process.exit(1);
}
if (model === 'text-only') {
  // The phrase in the model's own text, not in Claude Code's errors, is no unchecked result.
  console.log(JSON.stringify({ ...base, is_error: true, result: ${JSON.stringify(UNCHECKED)} }));
  process.exit(1);
}
console.log(JSON.stringify({ ...base, result: 'done' }));
`,
  );
  chmodSync(join(bin, 'claude'), 0o755);
  return { bin, log };
}

const calls = (log) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []);
const claudeTier = (model) => ({ provider: 'claude', model, effort: 'low' });
const card = () => parseCard('# T-91: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add(a, b) shall return a + b.\n');

let savedPath;
let savedOff;
let stub;
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  savedPath = process.env.PATH;
  savedOff = process.env[OFF_SWITCH];
  stub = stubClaude();
  process.env.PATH = `${stub.bin}:${savedPath}`;
});
afterEach(() => {
  process.env.PATH = savedPath;
  if (savedOff === undefined) delete process.env[OFF_SWITCH];
  else process.env[OFF_SWITCH] = savedOff;
});

test('REQ-RUN-91 a Claude result with is_error, exit 1 and the auto-mode unchecked text gives status unchecked', () => {
  const { dir } = fixtureRepo();
  const w = runWorker(claudeTier('unchecked-none'), 'p', dir, fixtureConfig());
  assert.equal(w.status, 'unchecked', w.output);
  assert.equal(w.cost, 0.01, 'usage and cost are still read');
  assert.equal(w.session, 's-unchecked-none');
});

test('REQ-RUN-91 any other is_error result still gives error, also when the model text holds the unchecked phrase', () => {
  const { dir } = fixtureRepo();
  assert.equal(runWorker(claudeTier('other-error'), 'p', dir, fixtureConfig()).status, 'error');
  assert.equal(runWorker(claudeTier('text-only'), 'p', dir, fixtureConfig()).status, 'error');
  assert.equal(runWorker(claudeTier('clean'), 'p', dir, fixtureConfig()).status, 'ok');
});

test('REQ-RUN-91 Keel never sets the off switch, and an inherited one does not reach the worker', () => {
  const { dir } = fixtureRepo();
  runWorker(claudeTier('clean'), 'p', dir, fixtureConfig());
  process.env[OFF_SWITCH] = '1';
  const w = runWorker(claudeTier('unchecked-none'), 'p', dir, fixtureConfig());
  assert.equal(w.status, 'unchecked');
  assert.deepEqual(
    calls(stub.log).map((c) => c.offSwitch),
    [null, null],
  );
});

test('REQ-RUN-91 an unchecked attempt with a passing diff reaches the gate and passes; its ledger row has unchecked: true', () => {
  const { dir } = fixtureRepo();
  const lines = [];
  const r = run({ repo: dir, card: card(), config: fixtureConfig({ tiers: [claudeTier('unchecked-fix')] }), log: (l) => lines.push(l) });
  assert.equal(r.pass, true, `${r.failure ?? ''}\n${lines.join('\n')}`);
  assert.equal(r.tier, 0);
  const rows = readLedger().filter((row) => row.card === 'T-91' && row.attempt === 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unchecked, true);
  assert.equal(rows[0].gatePass, true);
  assert.equal(rows[0].attemptPass, true);
  assert.ok(
    lines.some((l) => /auto mode could not check/.test(l)),
    `the run says why it gates an unchecked attempt:\n${lines.join('\n')}`,
  );
});

test('REQ-RUN-91 an unchecked attempt whose gate fails escalates as for any gate failure', () => {
  const { dir } = fixtureRepo();
  const tiers = [claudeTier('unchecked-none'), claudeTier('fix')];
  const r = run({ repo: dir, card: card(), config: fixtureConfig({ tiers }) });
  assert.equal(r.pass, true, r.failure);
  assert.equal(r.tier, 1);
  const [first, second] = readLedger().filter((row) => row.card === 'T-91');
  assert.equal(first.unchecked, true);
  assert.equal(first.gatePass, false);
  assert.ok(first.head, 'the gate ran on the unchecked attempt');
  assert.equal(second.unchecked, undefined, 'a clean attempt has no unchecked mark');
  assert.deepEqual(
    calls(stub.log).map((c) => c.model),
    ['unchecked-none', 'fix'],
  );
});

test('REQ-RUN-91 a findings turn that ends unchecked is gated like an ok one, and its row has unchecked: true', () => {
  const { dir } = fixtureRepo();
  const scripts = tmp('keel-scripts-');
  const replies = join(scripts, 'replies.json');
  writeFileSync(replies, JSON.stringify(['FINDING low src/add.js:1 negative sums are not tested\nVERDICT: pass', 'VERDICT: pass']));
  // A reviewer that gives the next reply on each call.
  const reviewer = join(scripts, 'reviewer.js');
  writeFileSync(
    reviewer,
    `const fs = require('fs');
fs.readFileSync(0);
const n = fs.existsSync(process.argv[2] + '.n') ? Number(fs.readFileSync(process.argv[2] + '.n', 'utf8')) : 0;
fs.writeFileSync(process.argv[2] + '.n', String(n + 1));
const all = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
console.log(all[Math.min(n, all.length - 1)]);
`,
  );
  const tiers = [
    { ...claudeTier('then-unchecked'), family: 'claude' },
    { provider: 'exec', family: 'codex', model: 'r', effort: 'high', command: ['node', reviewer, replies] },
  ];
  const lines = [];
  const r = run({
    repo: dir,
    card: card(),
    config: fixtureConfig({ review: true, learnStart: false, fixLowFindings: true, tiers }),
    log: (l) => lines.push(l),
  });
  assert.equal(r.pass, true, `${r.failure ?? ''}\n${lines.join('\n')}`);
  const [row] = readLedger().filter((x) => x.role === 'fix-findings');
  assert.equal(row.unchecked, true, lines.join('\n'));
  assert.equal(row.workerStatus, 'ok');
  assert.equal(row.outcome, 'fixed', 'the turn was gated and its diff accepted');
  assert.equal(r.receipt.head, row.head);
  assert.ok(
    lines.some((l) => /^findings turn: auto mode could not check/.test(l)),
    lines.join('\n'),
  );
  const [attemptRow] = readLedger().filter((x) => x.card === 'T-91' && x.role === undefined);
  assert.equal(attemptRow.unchecked, undefined, 'the clean attempt has no unchecked mark');
});
