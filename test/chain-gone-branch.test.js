import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chain } from '../src/chain.js';
import { tmp } from './helpers.js';

const runCard = async (id) => ({ code: 0, signal: null, output: `keel: ${id}: inReview\n` });
const steps = (...ids) => ids.map((id) => ({ id }));
const readState = (file) => JSON.parse(readFileSync(file, 'utf8'));
const gone = (id) => `ship: SKIPPED keel/${id}: branch not found here or on origin`;
const dropLine = (id) => `chain: keel/${id} no longer exists; dropped from the ship queue`;

/** Run a chain of `ids` against a repo with no origin, with a `ship` that answers each call with `answers` in turn. */
async function run(ids, ...answers) {
  const dir = tmp('keel-chain-gone-');
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const stateFile = join(dir, 'state', 'chain', 'repo.json');
  const calls = [];
  const ship = async (_repo, branches) => {
    calls.push(branches);
    return answers.length > 1 ? answers.shift() : answers[0];
  };
  const lines = [];
  const r = await chain({
    repo,
    steps: steps(...ids),
    runCard,
    ship,
    memory: () => 90,
    sleep: async () => {},
    now: () => 0,
    log: (l) => lines.push(l),
    stateFile,
  });
  return { ...r, lines, calls, saved: readState(stateFile) };
}

const shipOut = (...lines) => ({ code: 1, signal: null, output: `${lines.join('\n')}\n` });

test('REQ-CHAIN-20 a branch ship reports gone here and on origin leaves the queue with a log line', async () => {
  const r = await run(['BUI-1'], shipOut(gone('BUI-1')));
  assert.deepEqual(r.calls, [['keel/BUI-1']]);
  assert.deepEqual(r.state.pending, []);
  assert.ok(!r.saved.pending.includes('BUI-1'));
  assert.ok(r.lines.includes(dropLine('BUI-1')), r.lines.join('\n'));
});

test('REQ-CHAIN-21 a ship round that only found gone branches is not reported as a failed ship', async () => {
  const r = await run(['BUI-1'], shipOut(gone('BUI-1')));
  assert.ok(!r.lines.some((l) => l.includes('ship failed')), r.lines.join('\n'));
  assert.equal(r.exitCode, 0);
});

test('REQ-CHAIN-20 a gone branch and a merged branch both leave the queue', async () => {
  const r = await run(['BUI-1', 'BUI-2'], shipOut(gone('BUI-1'), 'ship: MERGED keel/BUI-2 via https://x/pull/1'));
  assert.deepEqual(r.calls, [['keel/BUI-1', 'keel/BUI-2']]);
  assert.deepEqual(r.saved.pending, []);
  assert.ok(r.lines.includes(dropLine('BUI-1')), r.lines.join('\n'));
  assert.ok(!r.lines.includes(dropLine('BUI-2')));
  assert.ok(!r.lines.some((l) => l.includes('ship failed')), r.lines.join('\n'));
  assert.equal(r.exitCode, 0);
});

test('REQ-CHAIN-20 a branch skipped for another reason stays queued and the ship still fails', async () => {
  const r = await run(['BUI-1'], shipOut('ship: SKIPPED keel/BUI-1: conflicts with the train'));
  assert.deepEqual(r.saved.pending, ['BUI-1']);
  assert.ok(!r.lines.includes(dropLine('BUI-1')));
  assert.ok(
    r.lines.some((l) => l.includes('ship failed')),
    r.lines.join('\n'),
  );
  assert.equal(r.exitCode, 1);
});

test('REQ-CHAIN-21 a gone branch beside another failure still reports the failed ship', async () => {
  const r = await run(['BUI-1', 'BUI-2'], shipOut(gone('BUI-1'), 'ship: SKIPPED keel/BUI-2: conflicts with the train'));
  assert.deepEqual(r.saved.pending, ['BUI-2']);
  assert.ok(r.lines.includes(dropLine('BUI-1')));
  assert.ok(
    r.lines.some((l) => l.includes('ship failed') && l.includes('keel/BUI-2 stay queued')),
    r.lines.join('\n'),
  );
  assert.equal(r.exitCode, 1);
});

test('REQ-CHAIN-21 a gone branch with a FAILED or BLOCKED line or a signal still reports the failed ship', async () => {
  for (const extra of ['ship: FAILED keel/BUI-9 at stage test', 'ship: BLOCKED the base is red']) {
    const r = await run(['BUI-1'], shipOut(gone('BUI-1'), extra));
    assert.deepEqual(r.saved.pending, []);
    assert.ok(
      r.lines.some((l) => l.includes('ship failed')),
      `${extra}\n${r.lines.join('\n')}`,
    );
    assert.equal(r.exitCode, 1);
  }
  const killed = await run(['BUI-1'], { code: null, signal: 'SIGTERM', output: `${gone('BUI-1')}\n` });
  assert.deepEqual(killed.saved.pending, []);
  assert.ok(
    killed.lines.some((l) => l.includes('ship failed (SIGTERM)')),
    killed.lines.join('\n'),
  );
  assert.equal(killed.exitCode, 1);
});

test('REQ-CHAIN-20 a gone line for a branch this chain did not queue changes nothing', async () => {
  const r = await run(['BUI-1'], shipOut(gone('BUI-7'), 'ship: SKIPPED keel/BUI-1: conflicts with the train'));
  assert.deepEqual(r.saved.pending, ['BUI-1']);
  assert.ok(!r.lines.some((l) => l.includes('no longer exists')));
});
