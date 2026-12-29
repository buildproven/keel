import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { run } from '../src/run.js';
import { fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

// A scripted builder: each call takes the next behaviour from a JSON list and logs the prompt it was given.
const BUILDER = `
const fs = require('fs');
const [script, log] = process.argv.slice(2);
const n = fs.existsSync(script + '.n') ? Number(fs.readFileSync(script + '.n', 'utf8')) : 0;
fs.writeFileSync(script + '.n', String(n + 1));
const mode = JSON.parse(fs.readFileSync(script, 'utf8'))[n];
fs.appendFileSync(log, JSON.stringify({ mode, prompt: fs.readFileSync(0, 'utf8') }) + '\\n');
if (mode === 'good') {
  fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
  fs.mkdirSync('test', { recursive: true });
  fs.writeFileSync('test/add.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(2, 3), 5);\\n");
}
// The findings turn adds its test to the test file the card added, as the turn's text says it may.
if (mode === 'extend') fs.appendFileSync('test/add.test.js', 'assert.strictEqual(add(-1, -1), -2);\\n');
// A worker that answers in a file, not in its reply (nightstack BUI-2498, BUI-2570, BUI-2594, BUI-2618, 2026-12).
if (mode === 'dismiss-file') fs.writeFileSync('KEEL_DISMISS', 'KEEL_DISMISS src/add.js:1 negative sums are covered by the sum rule\\n');
console.log('done');
console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5 }, session_id: 's' + (n + 1) }));
`;
const REVIEWER = `
const fs = require('fs');
const [script] = process.argv.slice(2);
fs.readFileSync(0);
const n = fs.existsSync(script + '.n') ? Number(fs.readFileSync(script + '.n', 'utf8')) : 0;
fs.writeFileSync(script + '.n', String(n + 1));
const replies = JSON.parse(fs.readFileSync(script, 'utf8'));
console.log(replies[Math.min(n, replies.length - 1)]);
`;
const LOW = 'FINDING low src/add.js:1 negative sums are not tested\nVERDICT: pass';
const CLEAN = 'VERDICT: pass';

let dir;
let logFile;
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  dir = tmp('keel-scripts-');
  logFile = join(dir, 'calls.jsonl');
});

const file = (name, body) => {
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
};
const setup = (modes, replies) =>
  fixtureConfig({
    review: true,
    learnStart: false,
    fixLowFindings: true,
    tiers: [
      {
        provider: 'exec',
        family: 'claude',
        model: 'b',
        effort: 'high',
        command: ['node', file('builder.js', BUILDER), file('modes.json', JSON.stringify(modes)), logFile],
      },
      {
        provider: 'exec',
        family: 'codex',
        model: 'r',
        effort: 'high',
        command: ['node', file('reviewer.js', REVIEWER), file('replies.json', JSON.stringify(replies))],
      },
    ],
  });
const calls = () =>
  readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
// A scoped card, as Linear cards are: the new test file it names is the only test path in scope.
const card = () =>
  parseCard(
    '# T-51: fix add\nkind: bug\nsize: S\npaths: src/add.js, test/add.test.js (new)\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n',
  );
const fixRow = () => readLedger().find((r) => r.role === 'fix-findings');

test('REQ-RUN-36 the corrective turn of a scoped card names its paths and the test files the card added, where a new test may go', () => {
  const { dir: repo } = fixtureRepo();
  const r = run({ repo, card: card(), config: setup(['good', 'extend'], [LOW, CLEAN]) });
  assert.equal(r.pass, true, r.failure);
  const turn = calls()[1].prompt;
  assert.match(turn, /Change only files matching: src\/add\.js, test\/add\.test\.js\./);
  assert.match(turn, /Put a new test in a test file this card added \(test\/add\.test\.js\)/);
  assert.doesNotMatch(turn, /put new tests in new test files/, 'a new test file would fall outside the card paths');
  assert.equal(fixRow().outcome, 'fixed', 'a test added to the card\u2019s own new test file passes scope and the lock');
  assert.match(readFileSync(join(r.worktree, 'test/add.test.js'), 'utf8'), /add\(-1, -1\)/);
});

test('REQ-RUN-36 a KEEL_DISMISS file the worker writes is read as its dismissals and never committed', () => {
  const { dir: repo } = fixtureRepo();
  const r = run({ repo, card: card(), config: setup(['good', 'dismiss-file'], [LOW, CLEAN]) });
  assert.equal(r.pass, true, r.failure);
  const row = fixRow();
  assert.equal(row.outcome, 'unchanged', 'nothing but the dismissal file changed, so the head is not gated again');
  assert.deepEqual(row.dismissed, [{ path: 'src/add.js', line: 1, reason: 'negative sums are covered by the sum rule' }]);
  assert.equal(existsSync(join(r.worktree, 'KEEL_DISMISS')), false);
  assert.equal(g(r.worktree, 'ls-files', 'KEEL_DISMISS'), '');
  assert.match(calls()[1].prompt, /Write the KEEL_DISMISS lines in your reply, not in a file\./);
});
