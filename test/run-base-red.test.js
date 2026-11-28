import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { baseRedOf, describeStop, run } from '../src/run.js';
import { BUGGY, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
/** One tier that plays `modes` in order, one per worker call (fake-worker `script`). */
const scripted = (modes, model) => {
  const file = join(tmp('keel-script-'), 'script.json');
  writeFileSync(file, JSON.stringify(modes));
  return { provider: 'exec', model, effort: 'high', command: ['node', FAKE, 'script', file] };
};
const card = parseCard('# T-72: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
// A test file the card never touches fails on the base: the red proof fails as `baseline-not-green` (REQ-GATE-52).
const RED_ON_BASE = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(1, 1), 2);\n";
const config = () =>
  fixtureConfig({ tiers: [scripted(['good'], 'cheap'), scripted(['good'], 'strong'), scripted(['good'], 'best')], learnStart: false });

let logFile;
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  logFile = join(tmp('keel-log-'), 'calls.jsonl');
  process.env.KEEL_FAKE_LOG = logFile;
});
const calls = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n') : []);

test('REQ-RUN-74 baseline-not-green stops at the first tier with base-red', () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, 'test/b.test.js': RED_ON_BASE });
  const log = [];
  const r = run({ repo: dir, card, config: config(), log: (m) => log.push(m) });
  assert.equal(r.pass, false);
  assert.equal(r.stopped, 'base-red', r.failure);
  assert.equal(calls().length, 1, 'no escalation: one worker call on the first tier');
  assert.deepEqual(r.baseRed.files, ['test/b.test.js']);
  assert.equal(r.baseRed.branch, 'main');
  assert.equal(r.baseRed.base, base);
  assert.match(r.baseRed.output, /b\.test\.js/, 'the failing output tail');
  assert.match(r.failure.split('\n')[0], /^base-red: `test\/b\.test\.js` fails on `main` \([0-9a-f]{12}\) too, outside this card/);
  assert.ok(r.worktree && existsSync(r.worktree), 'the work is kept for the build after the base is fixed');
  const stop = describeStop(r);
  assert.match(stop, /^STOPPED \(base-red\):\nbase-red: `test\/b\.test\.js`/, 'the stop line names the failing files');
  assert.ok(!log.some((m) => /attempt 1 failed/.test(m)), 'not reported as an ordinary failed attempt');
  const rows = readLedger().filter((x) => x.card === 'T-72' && x.tier !== undefined && !x.role);
  assert.equal(rows.at(-1)?.workerStatus, 'base-red', 'the attempt says nothing about the model (REQ-RUN-21)');
});

test('REQ-RUN-74 a green base still escalates a failed attempt as before', () => {
  const { dir } = fixtureRepo();
  const tiers = [scripted(['fix-only'], 'cheap'), scripted(['good'], 'strong')];
  const r = run({ repo: dir, card, config: fixtureConfig({ tiers, learnStart: false }) });
  assert.equal(r.pass, true, r.failure);
  assert.equal(calls().length, 2, 'the no-test failure escalated to the next tier');
});

/** A card scoped by `header` lines (paths, allowEdits). */
const scoped = (header) => parseCard(`# T-72: fix add\nkind: bug\nsize: S\n${header}\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n`);

test("REQ-RUN-74 a red base file inside the card's paths escalates as before: a stronger tier may fix it", () => {
  const { dir } = fixtureRepo({ ...BUGGY, 'test/b.test.js': RED_ON_BASE });
  const own = scoped('paths: src/add.js, test/add.test.js, test/b.test.js');
  const r = run({ repo: dir, card: own, config: config() });
  assert.notEqual(r.stopped, 'base-red', r.failure);
  assert.ok(calls().length > 1, 'the failed attempt escalated');
});

test("REQ-RUN-74 a red base file the card's allowEdits names escalates as before, with no paths", () => {
  const { dir } = fixtureRepo({ ...BUGGY, 'test/b.test.js': RED_ON_BASE });
  const r = run({ repo: dir, card: scoped('allowEdits: test/b.test.js'), config: config() });
  assert.notEqual(r.stopped, 'base-red', r.failure);
  assert.ok(calls().length > 1, 'the failed attempt escalated');
});

test('REQ-RUN-74 with red base files inside and outside the card, base-red names only the outside ones', () => {
  const { dir } = fixtureRepo({ ...BUGGY, 'test/a.test.js': RED_ON_BASE, 'test/b.test.js': RED_ON_BASE });
  // Every file runs, so the output names both red files.
  const all = 'rc=0; for f in test/*.js; do node "$f" || rc=1; done; exit $rc';
  const both = { ...config(), testCommand: all, heldOutCommand: all, checks: { test: all } };
  const r = run({ repo: dir, card: scoped('paths: src/add.js, test/add.test.js, test/a.test.js'), config: both });
  assert.equal(r.stopped, 'base-red', r.failure);
  assert.equal(calls().length, 1);
  assert.deepEqual(r.baseRed.files, ['test/b.test.js']);
  assert.match(r.failure.split('\n')[0], /^base-red: `test\/b\.test\.js` fails on `main`/);
});

test('REQ-RUN-74 a red base whose output names no file escalates as before: nothing shows it is outside the card', () => {
  // A targeted baseline of the card's own proof files that timed out, say: baseline-not-green with no files (REQ-GATE-52).
  const receipt = { results: [{ name: 'red-proof', pass: false, problems: [{ rule: 'baseline-not-green' }], output: 'timed out' }] };
  assert.equal(baseRedOf(receipt, scoped('paths: src/add.js')), null);
  assert.equal(
    baseRedOf({ results: [{ ...receipt.results[0], problems: [{ rule: 'baseline-not-green', files: [] }] }] }, scoped('')),
    null,
  );
  const outside = { results: [{ ...receipt.results[0], problems: [{ rule: 'baseline-not-green', files: ['test/b.test.js'] }] }] };
  assert.deepEqual(baseRedOf(outside, scoped('paths: src/add.js')), { files: ['test/b.test.js'], output: 'timed out' });
});
