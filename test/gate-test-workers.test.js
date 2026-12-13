import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
// Namespace imports: on the code before BUI-2523, a missing export fails only its own test.
import * as envs from '../src/env.js';
import { gate } from '../src/gate.js';
import { commit, fixtureConfig, fixtureRepo, tmp, write } from './helpers.js';

// REQ-SLOT-5: the gate admits one gate per `gateCores` idle cores (REQ-SLOT-1), so its test runs get that share as a
// worker cap. On 2026-12-12 retire-runway gates failed 4 times on 15 s test timeouts at load 25-35 on 18 CPUs: each
// test runner started one worker per core beside the other gates.

const BIN = resolve('bin/keel.js');

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  // The operator's shell may hold its own values; the gate's share replaces them, and VITEST_MAX_WORKERS is never added.
  process.env.KEEL_TEST_WORKERS = '99';
  process.env.PYTEST_XDIST_AUTO_NUM_WORKERS = '99';
  delete process.env.VITEST_MAX_WORKERS;
});

/** A command that appends its environment, as one JSON line, to `out`. */
const probe = (out) => `node -e "require('fs').appendFileSync(process.argv[1], JSON.stringify(process.env) + '\\n')" '${out}'`;
/** Every environment a probe wrote, in order. */
const seen = (out) =>
  existsSync(out)
    ? readFileSync(out, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const workers = (env) => [env.KEEL_TEST_WORKERS, env.PYTEST_XDIST_AUTO_NUM_WORKERS, env.VITEST_MAX_WORKERS];
const chore = (extra = '') => parseCard(`# T-1: tidy\nkind: chore\nsize: S\n${extra}`);

test('REQ-SLOT-5 the test worker env is the core share: gateCores, else 2, never VITEST_MAX_WORKERS', () => {
  assert.equal(typeof envs.testWorkerEnv, 'function', 'env.js exports testWorkerEnv');
  assert.deepEqual(envs.testWorkerEnv({ gateCores: null }), { KEEL_TEST_WORKERS: '2', PYTEST_XDIST_AUTO_NUM_WORKERS: '2' });
  assert.deepEqual(envs.testWorkerEnv({}), { KEEL_TEST_WORKERS: '2', PYTEST_XDIST_AUTO_NUM_WORKERS: '2' });
  assert.deepEqual(envs.testWorkerEnv({ gateCores: 0 }), { KEEL_TEST_WORKERS: '1', PYTEST_XDIST_AUTO_NUM_WORKERS: '1' });
  assert.deepEqual(envs.testWorkerEnv({ gateCores: 1 }), { KEEL_TEST_WORKERS: '1', PYTEST_XDIST_AUTO_NUM_WORKERS: '1' });
  assert.deepEqual(envs.testWorkerEnv({ gateCores: 4 }), { KEEL_TEST_WORKERS: '4', PYTEST_XDIST_AUTO_NUM_WORKERS: '4' });
});

test('REQ-SLOT-5 the gate runs testCommand with KEEL_TEST_WORKERS and PYTEST_XDIST_AUTO_NUM_WORKERS set to 2 by default', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { 'notes.txt': 'x\n' });
  const out = join(tmp('keel-env-'), 'env.jsonl');
  const config = fixtureConfig({ checks: { test: probe(out) }, testCommand: probe(out) });
  const r = gate({ repo: dir, base, card: chore(), config });
  assert.equal(r.pass, true, JSON.stringify(r.results));
  const runs = seen(out);
  assert.ok(runs.length >= 1, 'the test command ran');
  for (const env of runs) assert.deepEqual(workers(env), ['2', '2', undefined]);
});

test('REQ-SLOT-5 with gateCores 4 the test command gets 4 workers', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { 'notes.txt': 'x\n' });
  const out = join(tmp('keel-env-'), 'env.jsonl');
  const config = fixtureConfig({ checks: { test: probe(out) }, testCommand: probe(out), gateCores: 4 });
  const r = gate({ repo: dir, base, card: chore(), config });
  assert.equal(r.pass, true, JSON.stringify(r.results));
  const runs = seen(out);
  assert.ok(runs.length >= 1, 'the test command ran');
  for (const env of runs) assert.deepEqual(workers(env), ['4', '4', undefined]);
});

test('REQ-SLOT-5 the held-out command gets the same worker env as the test command', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { 'notes.txt': 'x\n' });
  const held = tmp('keel-held-');
  write(held, { 'test/held.test.js': 'process.exit(0);\n' });
  const out = join(tmp('keel-env-'), 'env.jsonl');
  const config = fixtureConfig({ checks: {}, testCommand: 'true', heldOutCommand: probe(out), gateCores: 3 });
  const r = gate({ repo: dir, base, card: chore(`heldOut: ${held}\n`), config });
  assert.equal(r.results.find((x) => x.name === 'held-out')?.pass, true, JSON.stringify(r.results));
  const runs = seen(out);
  assert.ok(runs.length >= 1, 'the held-out command ran');
  for (const env of runs) assert.deepEqual(workers(env), ['3', '3', undefined]);
});

test('REQ-SLOT-5 the regression run of testCommand and the test-files command of the red proof get the same worker env', () => {
  const { dir, base } = fixtureRepo();
  const red = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(1, 1), 2);\n";
  commit(dir, { 'src/add.js': 'export const add = (a, b) => a + b;\n', 'test/add.test.js': red });
  const out = join(tmp('keel-env-'), 'env.jsonl');
  // The suite names each file it runs, so the red proof targets the new file with testFilesCommand (REQ-GATE-33).
  const suite = `${probe(out)}; for f in test/*.js; do echo "$f"; node "$f" || exit 1; done`;
  const files = `${probe(out)}; for f in {files}; do node "$f" || exit 1; done`;
  const config = fixtureConfig({ testCommand: suite, checks: { lint: 'true' }, testFilesCommand: files });
  const card = parseCard('# T-1: fix add\nkind: bug\nsize: S\n\n- REQ-ADD-1: add shall sum.\n');
  const r = gate({ repo: dir, base, card, config });
  assert.equal(r.pass, true, JSON.stringify(r.results));
  const runs = seen(out);
  // regression-on-head, the files command on head, then on base.
  assert.ok(runs.length >= 3, `the suite and test-files commands ran: ${runs.length} runs`);
  assert.equal(r.results.find((x) => x.name === 'targeted-on-head')?.targeted, true, JSON.stringify(r.results));
  for (const env of runs) assert.deepEqual(workers(env), ['2', '2', undefined]);
});

test('REQ-SLOT-5 keel test gives testCommand the same worker env as the gate', () => {
  const { dir } = fixtureRepo();
  const out = join(tmp('keel-env-'), 'env.jsonl');
  commit(dir, { 'keel.json': JSON.stringify({ checks: { test: probe(out) }, testCommand: probe(out), gateCores: 5 }) }, 'chore: cfg');
  const r = spawnSync(process.execPath, [BIN, 'test', '--repo', dir], {
    encoding: 'utf8',
    env: { ...process.env, KEEL_GATE_SLOTS: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(workers(seen(out)[0]), ['5', '5', undefined]);
});
