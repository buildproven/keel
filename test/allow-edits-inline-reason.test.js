// REQ-RUN-99: an `allowEdits: <path> — <reason>` line names <path>, not every word of the reason. From 2026-10 to
// 2026-12, 54 blocked runs asked only for existing test files with the reason on the same line, and no model was asked.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { requestedEdits, run } from '../src/run.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

test('REQ-RUN-99 requestedEdits reads the path of a line that also gives its reason', () => {
  const cases = {
    'allowEdits: test/a.test.js — BUI-1 changes what it asserts': ['test/a.test.js'],
    'allowEdits: test/a.test.js – old wording': ['test/a.test.js'],
    'allowEdits: test/a.test.js - old wording': ['test/a.test.js'],
    'allowEdits: test/a.test.js -- old wording': ['test/a.test.js'],
    'allowEdits: test/a.test.js (its copy list at :48-58)': ['test/a.test.js'],
    'allowEdits: test/a.test.js: the copy list': ['test/a.test.js'],
    'allowEdits: `test/a.test.js` — quoted': ['test/a.test.js'],
    '- allowEdits: test/a.test.js — a list item': ['test/a.test.js'],
    'allowEdits: test/a.test.js, test/b.test.js — both pin the old text': ['test/a.test.js', 'test/b.test.js'],
    'allowEdits: test/a.test.js test/b.test.js': ['test/a.test.js', 'test/b.test.js'],
    'allowEdits: app/(shop)/[id]/a.test.ts — a route group': ['app/(shop)/[id]/a.test.ts'],
    'allowEdits: test/a-b.test.js': ['test/a-b.test.js'],
  };
  for (const [line, paths] of Object.entries(cases)) assert.deepEqual(requestedEdits(`Why.\n${line}\n`), paths, line);
});

test('REQ-RUN-99 a word after the paths that no separator marks as a reason stays in the list, so nothing is granted by guess', () => {
  assert.deepEqual(requestedEdits('allowEdits: test/a.test.js because keel.json'), ['test/a.test.js', 'because', 'keel.json']);
});

const JSON_OUT = 'console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));';
const builder = (line) => ({
  provider: 'exec',
  family: 'claude',
  model: 'exec-build',
  effort: 'low',
  command: [
    'node',
    '-e',
    `const fs = require('fs'); const p = fs.readFileSync(0, 'utf8');
if (!p.includes('Keel approved allowEdits')) fs.writeFileSync('KEEL_BLOCKED', ${JSON.stringify(`The old test is wrong.\n${line}\n`)});
else {
  fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
  fs.appendFileSync('test/basic.test.js', '// updated for REQ-ADD-1\\n');
  fs.writeFileSync('test/add.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(2, 3), 5);\\n");
}
${JSON_OUT}`,
  ],
});

function approver() {
  const log = join(tmp('keel-approve-'), 'asked');
  const script = `const fs = require('fs'); const p = fs.readFileSync(0, 'utf8');
if (p.includes('asks to edit existing test files')) { fs.appendFileSync(${JSON.stringify(log)}, 'x'); console.log('APPROVE: REQ-ADD-1 changes it'); }
else console.log('VERDICT: pass');`;
  return {
    asked: () => (existsSync(log) ? readFileSync(log, 'utf8').length : 0),
    tier: { provider: 'exec', family: 'codex', model: 'exec-approve', effort: 'high', command: ['node', '-e', script] },
  };
}
const card = () => parseCard('# BUI-9: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');

test('REQ-RUN-99 a test-only request with an inline reason reaches the approver and the run continues', () => {
  const { dir } = fixtureRepo();
  const a = approver();
  const tiers = [builder('allowEdits: test/basic.test.js — it asserts the old sum'), a.tier];
  const r = run({ repo: dir, card: card(), config: fixtureConfig({ review: true, tiers }) });
  assert.equal(r.pass, true, r.failure);
  assert.equal(a.asked(), 1);
  assert.deepEqual(r.approvedEdits[0].paths, ['test/basic.test.js']);
});

test('REQ-RUN-99 an inline reason does not open the approval to a policy file or a source file', () => {
  for (const path of ['keel.json', 'src/add.js']) {
    const { dir } = fixtureRepo();
    const a = approver();
    const tiers = [builder(`allowEdits: test/basic.test.js — old sum\nallowEdits: ${path} — needed too`), a.tier];
    const r = run({ repo: dir, card: card(), config: fixtureConfig({ review: true, tiers }) });
    assert.equal(r.stopped, 'blocked', path);
    assert.equal(a.asked(), 0, path);
  }
});
