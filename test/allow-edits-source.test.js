// REQ-RUN-104: another family may approve an ordinary file outside the card's paths, never a policy file.
// REQ-RUN-105: a Claude worker loads only the tools it uses.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { DEFAULTS, parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { buildPrompt, run } from '../src/run.js';
import { workerCommand } from '../src/workers.js';
import { BUGGY, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const card = (paths = '["test/add.test.js", "docs/**"]') =>
  parseCard(`# BUI-9: fix add\nkind: bug\nsize: S\n${paths ? `paths: ${paths}\n` : ''}\n## Requirements\n- REQ-ADD-1: add shall sum.\n`);
const JSON_OUT = 'console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));';

/** A builder that asks for `paths` until Keel approves, then fixes src/add.js. */
const builder = (paths) => ({
  provider: 'exec',
  family: 'claude',
  model: 'exec-build',
  effort: 'low',
  command: [
    'node',
    '-e',
    `const fs = require('fs'); const p = fs.readFileSync(0, 'utf8');
if (!p.includes('Keel approved allowEdits')) {
  fs.writeFileSync('KEEL_BLOCKED', ${JSON.stringify(paths)}.map((x) => 'allowEdits: ' + x + ' — the fix is there').join('\\n') + '\\n');
} else {
  fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
  fs.writeFileSync('test/add.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(2, 3), 5);\\n");
}
${JSON_OUT}`,
  ],
});

/** The other family: logs each approval prompt and answers it with `answer`; any other prompt is a passing review. */
function approver(answer = 'APPROVE: REQ-ADD-1 needs src/add.js') {
  const log = join(tmp('keel-approve-'), 'asked');
  return {
    asked: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    tier: {
      provider: 'exec',
      family: 'codex',
      model: 'exec-approve',
      effort: 'high',
      command: [
        'node',
        '-e',
        `const fs = require('fs'); const p = fs.readFileSync(0, 'utf8');
if (p.includes('asks to edit existing test files')) { fs.appendFileSync(${JSON.stringify(log)}, p); console.log(${JSON.stringify(answer)}); }
else console.log('VERDICT: pass');`,
      ],
    },
  };
}
const go = (dir, paths, a, { c = card(), ...config } = {}) =>
  run({ repo: dir, card: c, config: fixtureConfig({ review: true, tiers: [builder(paths), a.tier], ...config }) });

test('REQ-RUN-104 a source file outside the card paths is approved by the other family and the run passes the scope check', () => {
  const { dir } = fixtureRepo();
  const a = approver();
  const r = go(dir, ['src/add.js'], a);
  assert.equal(r.pass, true, r.failure);
  assert.deepEqual(r.approvedEdits, [{ paths: ['src/add.js'], by: 'exec/exec-approve/high', reason: 'REQ-ADD-1 needs src/add.js' }]);
  assert.match(a.asked(), /outside the card's paths\. Approve such a file only if a requirement of the card cannot be met without/);
  assert.match(g(dir, 'show', `${r.branch}:src/add.js`), /a \+ b/);
  assert.ok(readLedger().some((row) => row.allowEditsApproved?.paths?.[0] === 'src/add.js'));
});

test('REQ-RUN-104 a source file and a test file are asked for in one request', () => {
  const { dir } = fixtureRepo();
  const a = approver();
  const r = go(dir, ['src/add.js', 'test/basic.test.js'], a);
  assert.deepEqual(r.approvedEdits?.[0]?.paths, ['src/add.js', 'test/basic.test.js'], r.failure);
});

test('REQ-RUN-104 a denied source file stops the run blocked with the reason', () => {
  const { dir } = fixtureRepo();
  const r = go(dir, ['src/add.js'], approver('DENY: the card can be met inside its paths'));
  assert.equal(r.stopped, 'blocked');
  assert.match(r.failure, /allowEdits denied by exec\/exec-approve\/high: the card can be met inside its paths/);
});

test('REQ-RUN-104 a protected, policy, manifest, runner or missing file leaves the whole request for a human', () => {
  const files = {
    ...BUGGY,
    'src/auth/login.js': 'export {};\n',
    'package.json': JSON.stringify({ type: 'module', scripts: { check: 'node scripts/check.mjs' } }),
    'scripts/check.mjs': '\n',
  };
  for (const path of ['src/auth/login.js', 'SRC/auth/login.js', 'keel.json', 'package.json', 'scripts/check.mjs', 'src/none.js']) {
    const { dir } = fixtureRepo(files);
    const a = approver();
    const r = go(dir, ['src/add.js', path], a, { checks: { c: 'npm run check' } });
    assert.equal(r.stopped, 'blocked', path);
    assert.equal(a.asked(), '', path);
  }
});

test('REQ-RUN-104 a folder, a link, or another spelling of a path leaves the request for a human', () => {
  for (const path of ['src', 'src/', './src/add.js', 'test', 'link.js']) {
    const { dir } = fixtureRepo({ ...BUGGY, 'src/auth/login.js': 'export {};\n' });
    symlinkSync('src/auth/login.js', join(dir, 'link.js'));
    g(dir, 'add', 'link.js');
    g(dir, 'commit', '-qm', 'link');
    const a = approver();
    assert.equal(go(dir, [path], a).stopped, 'blocked', path);
    assert.equal(a.asked(), '', path);
  }
});

test('REQ-RUN-104 a card without paths, and approveAllowEdits false, ask no model for a source file', () => {
  for (const over of [{ c: card('') }, { approveAllowEdits: false }]) {
    const { dir } = fixtureRepo();
    const a = approver();
    assert.equal(go(dir, ['src/add.js'], a, over).stopped, 'blocked');
    assert.equal(a.asked(), '');
  }
});

test('REQ-RUN-104 the builder prompt says another model may approve an ordinary file outside the paths', () => {
  const text = buildPrompt(card(), fixtureConfig(), null);
  assert.match(text, /the same holds for an existing source or docs file outside the paths that a requirement cannot be met without/);
});

test('REQ-RUN-105 a default Claude worker, builder or reviewer, loads only the tools it uses', () => {
  const tier = { provider: 'claude', model: 'm', effort: 'low' };
  for (const schema of [null, { type: 'object' }]) {
    const { args } = workerCommand(tier, 'P', DEFAULTS, null, schema);
    assert.equal(args[args.indexOf('--tools') + 1], 'Bash,Read,Edit,Write,WebFetch,WebSearch');
  }
});
