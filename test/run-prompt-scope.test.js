import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { buildPrompt, run } from '../src/run.js';
import { BUGGY, REGRESSION_TEST, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const KINDS = ['bug', 'feature', 'refactor', 'ui', 'infra', 'chore'];
const prompt = (kind, paths = '') =>
  buildPrompt(parseCard(`# T-1: card\nkind: ${kind}\nsize: S\n${paths ? `paths: ${paths}\n` : ''}`), fixtureConfig(), null);

for (const kind of KINDS) {
  test(`REQ-RUN-72 the ${kind} builder prompt asks for the whole change set in one KEEL_BLOCKED`, () => {
    for (const text of [prompt(kind), prompt(kind, '["src/a.js"]')]) {
      assert.match(text, /list every file you expect to change before you edit any/i);
      assert.match(text, /package\.json/);
      assert.match(text, /locked or outside the card's paths/i);
      assert.match(
        text,
        /write all of those files \(never one the card already allows\) in one KEEL_BLOCKED, one `allowEdits: <path>` line each/i,
      );
      // The REQ-RUN-30 meeting point: tests alone go to a model; any other file makes it a human's, still in one ask.
      assert.match(text, /every one is an existing test file, another model may approve them/i);
      assert.match(text, /when any is not .*a human must grant the set, so still list all of them at once/i);
      // The plan comes before the first edit: it precedes the card body, not after it.
      assert.ok(text.indexOf('list every file you expect to change') < text.indexOf('# Card'));
    }
  });

  test(`REQ-RUN-73 the ${kind} builder prompt says edit tool, not sed -i`, () => {
    const text = prompt(kind);
    assert.match(text, /change files with your edit tool, not `sed -i`/i);
    assert.match(text, /re-read the file after each replace/i);
  });
}

// How a REQ-RUN-72 request meets REQ-RUN-30: a set of only existing tests goes to the other model in one ask; a set
// with any other file reaches no model and stops blocked with every path, so a human grants it in one round.
const card = () => parseCard('# BUI-9: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const JSON_OUT = 'console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));';

/** A builder that asks for every path in `paths` in one KEEL_BLOCKED until Keel approves, then fixes add(). */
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
  fs.writeFileSync('KEEL_BLOCKED', 'The change needs these files.\\n' + ${JSON.stringify(paths)}.map((x) => 'allowEdits: ' + x).join('\\n') + '\\n');
} else {
  fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
  fs.appendFileSync('test/basic.test.js', '// updated for REQ-ADD-1\\n');
}
${JSON_OUT}`,
  ],
});

function approver() {
  const log = join(tmp('keel-approve-'), 'asked');
  return {
    asked: () => (existsSync(log) ? readFileSync(log, 'utf8').length : 0),
    tier: {
      provider: 'exec',
      family: 'codex',
      model: 'exec-approve',
      effort: 'high',
      command: [
        'node',
        '-e',
        `const fs = require('fs'); const p = fs.readFileSync(0, 'utf8');
if (p.includes('asks to edit existing test files')) { fs.appendFileSync(${JSON.stringify(log)}, 'x'); console.log('APPROVE: REQ-ADD-1 changes both tests'); }
else console.log('VERDICT: pass');`,
      ],
    },
  };
}

test('REQ-RUN-72 a one-round request of only existing test files is approved by the other model in one ask', () => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  const { dir } = fixtureRepo({ ...BUGGY, ...REGRESSION_TEST });
  const a = approver();
  const paths = ['test/basic.test.js', 'test/add.test.js'];
  run({ repo: dir, card: card(), config: fixtureConfig({ review: true, tiers: [builder(paths), a.tier] }) });
  assert.equal(a.asked(), 1);
  assert.deepEqual(
    readLedger().flatMap((row) => row.allowEditsApproved?.paths ?? []),
    paths,
  );
});

test('REQ-RUN-72 a one-round request with package.json or a source file reaches no model and stops blocked with every path', () => {
  for (const other of ['package.json', 'src/add.js']) {
    process.env.KEEL_STATE_DIR = tmp('keel-state-');
    const { dir } = fixtureRepo();
    const a = approver();
    const paths = ['test/basic.test.js', other];
    const r = run({ repo: dir, card: card(), config: fixtureConfig({ review: true, tiers: [builder(paths), a.tier] }) });
    assert.equal(r.stopped, 'blocked', other);
    assert.equal(a.asked(), 0, other);
    for (const p of paths) assert.match(r.failure, new RegExp(`allowEdits: ${p.replaceAll('.', '\\.')}`), other);
  }
});

for (const kind of KINDS) {
  test(`REQ-RUN-72 the ${kind} builder prompt has one trigger for allowEdits lines, not a second per-test one`, () => {
    const text = prompt(kind);
    assert.doesNotMatch(text, /if an existing test asserts behavior the card changes/i);
    assert.doesNotMatch(text, /one line per such file/i);
    assert.match(text, /follow the change-set rule above/i);
  });
}
