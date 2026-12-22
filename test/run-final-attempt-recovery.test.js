import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { readLedger, stateDir } from '../src/ledger.js';
import { run } from '../src/run.js';
import { fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const card = (id = 'T-45') => parseCard(`# ${id}: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n`);
const tier = (model) => ({ provider: 'exec', model, effort: 'low', command: ['node', FAKE, 'good'] });

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-final-recovery-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-final-recovery-log-'), 'calls.jsonl');
});

test('REQ-RUN-45 a hook-rejected final ok attempt saves a patch and resets its worktree', () => {
  const { dir, base } = fixtureRepo();
  const hook = join(dir, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho rejected by hook >&2\nexit 1\n');
  chmodSync(hook, 0o755);

  const result = run({
    repo: dir,
    card: card(),
    config: fixtureConfig({ tiers: [tier('weak'), tier('strong')], maxAttempts: 2, learnStart: false }),
  });

  assert.equal(result.stopped, 'max-attempts');
  assert.equal(g(result.worktree, 'status', '--porcelain'), '', 'the final rejected commit does not stay dirty forever');
  assert.equal(g(result.worktree, 'rev-parse', 'HEAD'), base);
  const patch = join(stateDir(), 'leftovers', 'T-45-attempt-2.patch');
  assert.ok(existsSync(patch), patch);
  assert.match(readFileSync(patch, 'utf8'), /src\/add\.js/);
});

test('REQ-RUN-49 a configuration stop records a blocked worker status so reports count its human stop', () => {
  const { dir } = fixtureRepo();
  const onlyOldTests = 'node test/basic.test.js';
  const result = run({
    repo: dir,
    card: card('T-49'),
    config: fixtureConfig({
      checks: { test: onlyOldTests },
      testCommand: onlyOldTests,
      heldOutCommand: onlyOldTests,
      tiers: [tier('builder')],
      maxAttempts: 1,
      learnStart: false,
    }),
  });

  assert.equal(result.stopped, 'config');
  assert.equal(readLedger().find((row) => !row.role).workerStatus, 'blocked');
});
