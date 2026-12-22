import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { run } from '../src/run.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const card = () => parseCard('# T-27: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const called = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
const reservedReviewer = (file) => ({
  provider: 'exec',
  family: 'claude',
  model: 'reserved-reviewer',
  effort: 'high',
  command: [
    'node',
    '-e',
    `const fs = require('fs'); fs.readFileSync(0); fs.appendFileSync(${JSON.stringify(file)}, 'called\\n'); console.log('APPROVE: REQ-ADD-1 changes the behavior'); console.log('VERDICT: pass');`,
  ],
});
const builder = {
  provider: 'exec',
  family: 'codex',
  model: 'builder',
  effort: 'low',
  command: ['node', FAKE, 'good'],
};

test('REQ-PLAN-3 a gate does not invoke a reviewer whose provider family is reserved', () => {
  const { dir } = fixtureRepo();
  const log = join(tmp('keel-reserved-review-'), 'calls');
  run({
    repo: dir,
    card: card(),
    config: fixtureConfig({
      review: true,
      reviewFallback: true,
      learnStart: false,
      maxAttempts: 1,
      tiers: [builder, reservedReviewer(log)],
    }),
    reserved: new Map([['claude', 'week 55% >= 50%']]),
  });
  assert.equal(called(log), '', 'the plan-window guard applies to the gate review chain');
});

test('REQ-PLAN-3 an allowEdits approval does not invoke a reviewer whose provider family is reserved', () => {
  const { dir } = fixtureRepo();
  const log = join(tmp('keel-reserved-approval-'), 'calls');
  const asks = {
    ...builder,
    command: [
      'node',
      '-e',
      `const fs = require('fs'); fs.readFileSync(0); fs.writeFileSync('KEEL_BLOCKED', 'The base test asserts old behavior.\\nallowEdits: test/basic.test.js\\n'); console.log(JSON.stringify({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));`,
    ],
  };
  const result = run({
    repo: dir,
    card: card(),
    config: fixtureConfig({ review: true, reviewFallback: true, learnStart: false, maxAttempts: 1, tiers: [asks, reservedReviewer(log)] }),
    reserved: new Map([['claude', 'week 55% >= 50%']]),
  });
  assert.equal(result.stopped, 'blocked');
  assert.equal(called(log), '', 'the plan-window guard applies to the allowEdits approval chain');
});
