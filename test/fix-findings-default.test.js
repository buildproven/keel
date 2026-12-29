import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { loadConfig, parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { run } from '../src/run.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

// A builder that fixes add on its first call and adds a test on any later (corrective) call; each call is logged and
// prints a session id, so a REQ-RUN-36 turn would have a session to continue.
const BUILDER = `
const fs = require('fs');
const [log] = process.argv.slice(2);
const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').length : 0;
fs.appendFileSync(log, JSON.stringify({ resume: process.env.KEEL_RESUME ?? null }) + '\\n');
if (n === 0) {
  fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
  fs.mkdirSync('test', { recursive: true });
  fs.writeFileSync('test/add.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(2, 3), 5);\\n");
} else {
  fs.writeFileSync('test/add-neg.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(-1, -1), -2);\\n");
}
console.log('done');
console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5 }, session_id: 's' + (n + 1) }));
`;
// A reviewer that passes every head with one low note, so the review always lists a note.
const REVIEWER = `
require('fs').readFileSync(0);
console.log('FINDING low src/add.js:1 negative sums are not tested\\nVERDICT: pass');
`;

let dir;
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  dir = tmp('keel-scripts-');
});

const builderCalls = () => {
  const log = join(dir, 'calls.jsonl');
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
};
const config = (over = {}) => {
  const builder = join(dir, 'builder.js');
  const reviewer = join(dir, 'reviewer.js');
  writeFileSync(builder, BUILDER);
  writeFileSync(reviewer, REVIEWER);
  return fixtureConfig({
    review: true,
    learnStart: false,
    tiers: [
      { provider: 'exec', family: 'claude', model: 'b', effort: 'high', command: ['node', builder, join(dir, 'calls.jsonl')] },
      { provider: 'exec', family: 'codex', model: 'r', effort: 'high', command: ['node', reviewer] },
    ],
    ...over,
  });
};
const card = () => parseCard('# T-101: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const fixRows = () => readLedger().filter((r) => r.role === 'fix-findings');

test('REQ-RUN-101 a keel.json without fixLowFindings loads it as false', () => {
  const { dir: repo } = fixtureRepo();
  commit(repo, { 'keel.json': JSON.stringify({ checks: { t: 'true' }, testCommand: 'true' }) }, 'cfg');
  assert.equal(loadConfig(repo, 'HEAD').fixLowFindings, false);
});

test('REQ-RUN-101 without fixLowFindings a passing attempt with review notes gets no corrective turn and no fix-findings row', () => {
  const { dir: repo } = fixtureRepo();
  const r = run({ repo, card: card(), config: config() });
  assert.equal(r.pass, true, r.failure);
  assert.equal(builderCalls().length, 1, 'no corrective turn was started');
  assert.equal(fixRows().length, 0);
  assert.deepEqual(r.followUps, [{ kind: 'bug', title: 'Review: negative sums are not tested', detail: 'low src/add.js:1' }]);
});

test('REQ-RUN-101 a repo that sets fixLowFindings true keeps the one corrective turn', () => {
  const { dir: repo } = fixtureRepo();
  const r = run({ repo, card: card(), config: config({ fixLowFindings: true }) });
  assert.equal(r.pass, true, r.failure);
  const calls = builderCalls();
  assert.equal(calls.length, 2, 'one corrective turn');
  assert.equal(calls[1].resume, 's1', 'the turn continues the session of the attempt');
  assert.equal(fixRows().length, 1);
});
