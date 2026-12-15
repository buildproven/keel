import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chain } from '../src/chain.js';
import { tmp } from './helpers.js';

const runCard = async (id) => ({ code: 0, signal: null, output: `keel: ${id}: inReview\n` });
const steps = (...ids) => ids.map((id) => ({ id }));
const readState = (file) => JSON.parse(readFileSync(file, 'utf8'));
const noChange = (id, base = 'main') => `ship: keel/${id} has no change against origin/${base}; dropped from the queue`;
const gone = (id) => `ship: SKIPPED keel/${id}: branch not found here or on origin`;
const dropLine = (id, base = 'main') => `chain: keel/${id} is already in ${base}; dropped from the ship queue`;
const shipOut = (...lines) => ({ code: 1, signal: null, output: `${lines.join('\n')}\n` });

/** Run a chain of `ids` against a repo with no origin, with a `ship` that answers every call with `answer`. */
async function run(ids, answer) {
  const dir = tmp('keel-chain-no-change-');
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const stateFile = join(dir, 'state', 'chain', 'repo.json');
  const calls = [];
  const unqueued = [];
  const lines = [];
  const r = await chain({
    repo,
    steps: steps(...ids),
    runCard,
    ship: async (_repo, branches) => {
      calls.push(branches);
      return answer;
    },
    memory: () => 90,
    sleep: async () => {},
    now: () => 0,
    log: (l) => lines.push(l),
    stateFile,
    queue: async () => {},
    unqueue: (_repo, branch) => unqueued.push(branch),
  });
  return { ...r, lines, calls, unqueued, saved: readState(stateFile) };
}

test('REQ-CHAIN-25 a branch ship found with no change against the base leaves the queue with a log line', async () => {
  const r = await run(['BUI-1'], shipOut(noChange('BUI-1')));
  assert.deepEqual(r.calls, [['keel/BUI-1']]);
  assert.deepEqual(r.saved.pending, []);
  assert.ok(r.lines.includes(dropLine('BUI-1')), r.lines.join('\n'));
  assert.deepEqual(r.unqueued, ['keel/BUI-1']);
});

test('REQ-CHAIN-25 the drop line names the base ship compared against', async () => {
  const r = await run(['BUI-1'], shipOut(noChange('BUI-1', 'trunk')));
  assert.deepEqual(r.saved.pending, []);
  assert.ok(r.lines.includes(dropLine('BUI-1', 'trunk')), r.lines.join('\n'));
});

test('REQ-CHAIN-25 a no-change line for a branch this chain did not queue changes nothing', async () => {
  const r = await run(['BUI-1'], shipOut(noChange('BUI-7'), 'ship: SKIPPED keel/BUI-1: conflicts with the train'));
  assert.deepEqual(r.saved.pending, ['BUI-1']);
  assert.ok(!r.lines.some((l) => l.includes('is already in')), r.lines.join('\n'));
  assert.deepEqual(r.unqueued, []);
});

test('REQ-CHAIN-26 a ship round that only found unchanged branches is not reported as a failed ship', async () => {
  const r = await run(['BUI-1'], shipOut(noChange('BUI-1')));
  assert.ok(!r.lines.some((l) => l.includes('ship failed')), r.lines.join('\n'));
  assert.equal(r.exitCode, 0);
});

test('REQ-CHAIN-26 unchanged, gone and merged branches together are not a failed ship', async () => {
  const r = await run(
    ['BUI-1', 'BUI-2', 'BUI-3'],
    shipOut(noChange('BUI-1'), gone('BUI-2'), 'ship: MERGED keel/BUI-3 via https://x/pull/1'),
  );
  assert.deepEqual(r.saved.pending, []);
  assert.ok(r.lines.includes(dropLine('BUI-1')), r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => l.includes('ship failed')), r.lines.join('\n'));
  assert.equal(r.exitCode, 0);
});

test('REQ-CHAIN-26 an unchanged branch beside a conflict skip keeps the other queued and reports the failed ship', async () => {
  const r = await run(['BUI-1', 'BUI-2'], shipOut(noChange('BUI-1'), 'ship: SKIPPED keel/BUI-2: conflicts with the train'));
  assert.deepEqual(r.saved.pending, ['BUI-2']);
  assert.ok(r.lines.includes(dropLine('BUI-1')), r.lines.join('\n'));
  assert.ok(
    r.lines.some((l) => l.includes('ship failed') && l.includes('keel/BUI-2 stay queued')),
    r.lines.join('\n'),
  );
  assert.equal(r.exitCode, 1);
});

test('REQ-CHAIN-26 an unchanged branch with a signal still reports the failed ship', async () => {
  const r = await run(['BUI-1'], { code: null, signal: 'SIGTERM', output: `${noChange('BUI-1')}\n` });
  assert.deepEqual(r.saved.pending, []);
  assert.ok(
    r.lines.some((l) => l.includes('ship failed (SIGTERM)')),
    r.lines.join('\n'),
  );
  assert.equal(r.exitCode, 1);
});
