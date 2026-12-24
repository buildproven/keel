import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chain } from '../src/chain.js';
import { tmp } from './helpers.js';
import { UsageError } from '../src/usage.js';

const runCard = async (id) => ({ code: 0, signal: null, output: `keel: ${id}: inReview\n` });
const readState = (file) => JSON.parse(readFileSync(file, 'utf8'));
const busy = { code: 3, signal: null, output: 'ship: repo is busy: ship pid 36494 holds /state/ship/repo/lock\n' };
const merged = { code: 0, signal: null, output: 'ship: MERGED keel/BUI-1 via https://x/pull/1\n' };

const setEnv = (vars) => {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

/** Run `fn` with the given environment variables set (undefined: unset), and put them back after. */
async function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  setEnv(vars);
  try {
    return await fn();
  } finally {
    setEnv(old);
  }
}

/** Run a chain of BUI-1 against a repo with no origin; `ship` gives `answers` in order, then the last one again. */
async function run(answers) {
  const dir = tmp('keel-chain-ship-busy-');
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const stateFile = join(dir, 'state', 'chain', 'repo.json');
  const calls = [];
  const lines = [];
  const waits = [];
  const r = await chain({
    repo,
    steps: [{ id: 'BUI-1' }],
    runCard,
    ship: async (_repo, branches) => {
      calls.push(branches);
      return answers[Math.min(calls.length, answers.length) - 1];
    },
    memory: () => 90,
    sleep: async (ms) => waits.push(ms),
    now: () => 0,
    log: (l) => lines.push(l),
    stateFile,
    queue: async () => {},
    unqueue: () => {},
  });
  return { ...r, lines, calls, waits, saved: readState(stateFile) };
}

test('REQ-CHAIN-27 a busy ship waits and runs the same ship again, not a failed ship', async () => {
  const r = await withEnv({ KEEL_CHAIN_SHIP_WAIT_MS: '1' }, () => run([busy, busy, merged]));
  assert.deepEqual(r.calls, [['keel/BUI-1'], ['keel/BUI-1'], ['keel/BUI-1']]);
  assert.equal(r.lines.filter((l) => l === 'chain: ship busy; waiting').length, 2, r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => l.includes('ship failed')), r.lines.join('\n'));
  assert.deepEqual(r.waits, [1, 1]);
  assert.deepEqual(r.saved.pending, []);
  assert.equal(r.exitCode, 0);
});

test('REQ-CHAIN-27 the wait between busy ships is 30000 ms by default', async () => {
  const r = await withEnv({ KEEL_CHAIN_SHIP_WAIT_MS: undefined }, () => run([busy, merged]));
  assert.deepEqual(r.waits, [30_000]);
  assert.equal(r.exitCode, 0);
});

test('REQ-CHAIN-27 exit 3 without the busy line is a failed ship, with no wait', async () => {
  const r = await run([{ code: 3, signal: null, output: 'ship: something else\n' }]);
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.waits, []);
  assert.ok(r.lines.includes('chain: ship failed (exit 3); keel/BUI-1 stay queued for the next ship'), r.lines.join('\n'));
  assert.equal(r.exitCode, 1);
});

test('REQ-CHAIN-27 the busy line with another exit status is a failed ship, with no wait', async () => {
  const r = await run([{ ...busy, code: 1 }]);
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.waits, []);
  assert.ok(
    r.lines.some((l) => l.startsWith('chain: ship failed (exit 1)')),
    r.lines.join('\n'),
  );
  assert.equal(r.exitCode, 1);
});

test('REQ-CHAIN-27 a wait or tries value that is not a whole number is a usage error', async () => {
  for (const vars of [
    { KEEL_CHAIN_SHIP_WAIT_MS: 'soon' },
    { KEEL_CHAIN_SHIP_WAIT_MS: '-1' },
    { KEEL_CHAIN_SHIP_TRIES: '0' },
    { KEEL_CHAIN_SHIP_TRIES: '1.5' },
  ]) {
    await withEnv(vars, () =>
      assert.rejects(
        () => run([merged]),
        (e) => e instanceof UsageError && e.message.includes(Object.keys(vars)[0]),
      ),
    );
  }
});

test('REQ-CHAIN-28 a ship still busy after the last try fails, keeps the branch queued, and exits 1', async () => {
  const r = await withEnv({ KEEL_CHAIN_SHIP_WAIT_MS: '1', KEEL_CHAIN_SHIP_TRIES: '2' }, () => run([busy]));
  assert.equal(r.calls.length, 2);
  assert.equal(r.lines.filter((l) => l.includes('ship failed (exit 3)')).length, 1, r.lines.join('\n'));
  assert.ok(r.lines.includes('chain: ship failed (exit 3); keel/BUI-1 stay queued for the next ship'), r.lines.join('\n'));
  assert.deepEqual(r.saved.pending, ['BUI-1']);
  assert.equal(r.exitCode, 1);
});

test('REQ-CHAIN-28 the busy tries are 120 by default', async () => {
  const r = await withEnv({ KEEL_CHAIN_SHIP_WAIT_MS: '1', KEEL_CHAIN_SHIP_TRIES: undefined }, () => run([busy]));
  assert.equal(r.calls.length, 120);
  assert.equal(r.waits.length, 119);
  assert.equal(r.exitCode, 1);
});
