import assert from 'node:assert/strict';
import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { run } from '../src/run.js';
import { fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

// BUI-2462: a max-attempts or blocked stop that leaves a clean worktree at the base keeps it (REQ-RUN-51 frees only
// auth and quota stops at once); the next run of the card frees it and builds from base (REQ-RUN-48).
const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const tier = (mode) => ({ provider: 'exec', family: 'exec', model: `m-${mode}`, effort: 'low', command: ['node', FAKE, mode] });
const result = `console.log(JSON.stringify({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));`;
/** Edits a file, then reports the card blocked: with a hook that rejects the leftovers commit, the worktree is reset (REQ-RUN-45). */
const editThenBlock = {
  provider: 'exec',
  family: 'exec',
  model: 'm-edit-block',
  effort: 'low',
  command: [
    'node',
    '-e',
    `const fs = require('fs'); fs.writeFileSync('half.txt', 'half done\\n'); fs.writeFileSync('KEEL_BLOCKED', 'needs a decision\\n'); ${result}`,
  ],
};
const config = (t) => fixtureConfig({ tiers: [t], learnStart: false, maxAttempts: 1 });
const card = () => parseCard('# T-62: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
});

/** Asserts the stopped run kept its worktree clean, on its own branch, at the base. */
const assertKeptAtBase = (r, base, lines) => {
  assert.ok(r.worktree, `the ${r.stopped} stop returns its worktree`);
  assert.ok(existsSync(r.worktree), 'the worktree is kept until the next run');
  assert.equal(g(r.worktree, 'status', '--porcelain'), '');
  assert.equal(g(r.worktree, 'rev-parse', 'HEAD'), base);
  assert.equal(g(r.worktree, 'symbolic-ref', '--short', 'HEAD'), 'keel/T-62');
  assert.ok(!lines.some((l) => l.startsWith('removed empty worktree')), `freed at stop:\n${lines.join('\n')}`);
};

/** Asserts the next run of the card removes the kept worktree and builds from base. */
const assertNextRunFrees = (dir, base, kept) => {
  const lines = [];
  const next = run({ repo: dir, card: card(), config: config(tier('good')), log: (l) => lines.push(l) });
  assert.equal(next.pass, true, next.failure);
  assert.ok(lines.includes(`removed kept worktree ${kept} of an earlier blocked run`), lines.join('\n'));
  assert.equal(next.worktree, kept);
  assert.equal(g(dir, 'merge-base', base, 'keel/T-62'), base, 'built from base');
};

for (const [mode, stopped] of [
  ['blocked', 'blocked'],
  ['crash', 'max-attempts'],
]) {
  test(`REQ-RUN-51 a ${stopped} stop that leaves a clean worktree at the base keeps it until the next run frees it`, () => {
    const { dir, base } = fixtureRepo();
    const lines = [];
    const r = run({ repo: dir, card: card(), config: config(tier(mode)), log: (l) => lines.push(l) });
    assert.equal(r.pass, false);
    assert.equal(r.stopped, stopped);
    assertKeptAtBase(r, base, lines);
    assertNextRunFrees(dir, base, r.worktree);
  });
}

test('REQ-RUN-45 a blocked stop whose leftovers commit a hook rejects keeps the reset worktree until the next run frees it', () => {
  const { dir, base } = fixtureRepo();
  const hook = join(dir, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho rejected by hook >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const lines = [];
  const r = run({ repo: dir, card: card(), config: config(editThenBlock), log: (l) => lines.push(l) });
  assert.equal(r.stopped, 'blocked');
  assertKeptAtBase(r, base, lines);
  rmSync(hook); // the retry's own commits must not be rejected
  assertNextRunFrees(dir, base, r.worktree);
});
