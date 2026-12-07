import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { escapedDefects } from '../src/escaped.js';
import { appendAttempt } from '../src/ledger.js';
import { commit, FIXED_SRC, fixtureRepo, g, REGRESSION_TEST, tmp } from './helpers.js';

const KEEL = fileURLToPath(new URL('../bin/keel.js', import.meta.url));
const GONE = 'dcfdac24'.repeat(5); // 40 hex digits no repo has
const SKIPPED = /^skipped 1 receipts whose commits git no longer has$/m;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const row = (over) => ({ run: over.card, attempt: 1, tier: 0, attemptPass: true, cost: 0.1, at: new Date().toISOString(), ...over });

/** One Keel change squash-merged on main, plus the receipt row for it. */
function mergedChange() {
  const { dir, base } = fixtureRepo();
  g(dir, 'checkout', '-q', '-b', 'keel/add-fix');
  const head = commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST }, 'fix: add sums');
  g(dir, 'checkout', '-q', 'main');
  g(dir, 'merge', '-q', '--squash', 'keel/add-fix');
  commit(dir, {}, 'fix add (#1)');
  return { dir, base, head, valid: row({ card: 'add-fix', repo: dir, base, head }) };
}

test('REQ-LED-6 a receipt whose head commit git no longer has is listed in notFound with its reason and counted unreadable', () => {
  const { dir, base, valid } = mergedChange();
  const gone = row({ card: 'lost-head', repo: dir, base, head: GONE });
  const out = escapedDefects([gone, valid]);
  assert.equal(out.unreadable, 1);
  assert.deepEqual(
    out.merged.map((m) => m.card),
    ['add-fix'],
  );
  assert.deepEqual(out.notFound, [{ card: 'lost-head', repo: dir, reason: 'commit gone (garbage-collected)' }]);
});

test('REQ-LED-6 a receipt whose base commit git no longer has is listed in notFound with its reason and counted unreadable', () => {
  const { dir, base, valid } = mergedChange();
  g(dir, 'checkout', '-q', '-b', 'keel/other', base);
  const head = commit(dir, { 'src/other.js': 'export const other = 1;\n' }, 'feat: other');
  g(dir, 'checkout', '-q', 'main');
  const gone = row({ card: 'lost-base', repo: dir, base: GONE, head });
  const out = escapedDefects([gone, valid]);
  assert.equal(out.unreadable, 1);
  assert.deepEqual(
    out.merged.map((m) => m.card),
    ['add-fix'],
  );
  assert.deepEqual(out.notFound, [{ card: 'lost-base', repo: dir, reason: 'commit gone (garbage-collected)' }]);
});

test('REQ-LED-6 with every commit present nothing is unreadable', () => {
  const { valid } = mergedChange();
  assert.equal(escapedDefects([valid]).unreadable, 0);
});

test('REQ-LED-7 keel report --dora survives a receipt naming a commit git no longer has and prints the skipped line', () => {
  const { dir, base, head } = mergedChange();
  appendAttempt({
    ...row({ card: 'lost-head', repo: dir, base, head: GONE }),
    workerStatus: 'ok',
    gatePass: true,
    usage: null,
    durationMs: 1,
  });
  appendAttempt({ ...row({ card: 'add-fix', repo: dir, base, head }), workerStatus: 'ok', gatePass: true, usage: null, durationMs: 1 });
  const out = execFileSync('node', [KEEL, 'report', '--dora'], { encoding: 'utf8', env: { ...process.env } });
  assert.match(out, SKIPPED);
  assert.match(out, new RegExp(`^${dir}: merged 1 `, 'm'));
});

test('REQ-LED-8 keel report --value survives a receipt naming a commit git no longer has and prints the skipped line', () => {
  const { dir, base, head } = mergedChange();
  appendAttempt({
    ...row({ card: 'lost-head', repo: dir, base, head: GONE }),
    workerStatus: 'ok',
    gatePass: true,
    usage: null,
    durationMs: 1,
  });
  appendAttempt({ ...row({ card: 'add-fix', repo: dir, base, head }), workerStatus: 'ok', gatePass: true, usage: null, durationMs: 1 });
  const out = execFileSync('node', [KEEL, 'report', '--value', '--days', '30'], { encoding: 'utf8', env: { ...process.env } });
  assert.match(out, SKIPPED);
  assert.match(out, /^Later fixed on the same lines: Keel 0% \(0 of 1\)/m);
});

test('REQ-LED-7 keel report --dora --value prints the skipped line once', () => {
  const { dir, base, head } = mergedChange();
  appendAttempt({
    ...row({ card: 'lost-head', repo: dir, base, head: GONE }),
    workerStatus: 'ok',
    gatePass: true,
    usage: null,
    durationMs: 1,
  });
  appendAttempt({ ...row({ card: 'add-fix', repo: dir, base, head }), workerStatus: 'ok', gatePass: true, usage: null, durationMs: 1 });
  const out = execFileSync('node', [KEEL, 'report', '--dora', '--value'], { encoding: 'utf8', env: { ...process.env } });
  assert.equal(out.match(/^skipped 1 receipts whose commits git no longer has$/gm)?.length, 1);
});
