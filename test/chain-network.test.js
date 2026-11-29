import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { NETWORK_WAITS_MIN, chain } from '../src/chain.js';
import { tmp } from './helpers.js';

const MIN = 60_000;

function clock() {
  let at = new Date(2026, 10, 28, 10, 0).getTime();
  const waits = [];
  return {
    now: () => at,
    sleep: async (ms) => {
      waits.push(ms);
      at += ms;
    },
    waits,
  };
}

/** A fake `keel run <id>`: each id answers from its own queue of results; the last one repeats. */
function runner(answers = {}) {
  const calls = [];
  const runCard = async (id) => {
    calls.push(id);
    const queue = answers[id] ?? [built(id)];
    return queue.length > 1 ? queue.shift() : queue[0];
  };
  return { runCard, calls };
}
const built = (id) => ({ code: 0, signal: null, output: `keel: ${id}: inReview\n` });
const unreachable = { code: 4, signal: null, output: 'keel: run stopped: network unreachable (api.linear.app: ETIMEDOUT)\n' };
const noFetch = {
  code: 4,
  signal: null,
  output:
    'keel: run stopped: cannot fetch remote origin (https://github.com/o/r.git): Connection reset by peer; pass --base <ref> to use a local ref\n',
};

function setup() {
  const dir = tmp('keel-chain-net-');
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  return { repo, stateFile: join(dir, 'state', 'chain', 'repo.json') };
}
const steps = (...ids) => ids.map((id) => ({ id }));
const ship = async () => ({ code: 0 });

test('REQ-CHAIN-7 a network stop is retried after a wait and the card then builds', async () => {
  const { repo, stateFile } = setup();
  const { runCard, calls } = runner({ 'BUI-1': [unreachable, noFetch, built('BUI-1')] });
  const c = clock();
  const lines = [];
  const result = await chain({
    repo,
    steps: steps('BUI-1', 'BUI-2'),
    runCard,
    ship,
    memory: () => 90,
    ...c,
    log: (l) => lines.push(l),
    stateFile,
  });
  assert.deepEqual(calls, ['BUI-1', 'BUI-1', 'BUI-1', 'BUI-2']);
  assert.deepEqual(c.waits, [1 * MIN, 2 * MIN]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.state.built, ['BUI-1', 'BUI-2']);
  assert.ok(
    lines.some((l) => /BUI-1: network unreachable \(api\.linear\.app: ETIMEDOUT\); waiting 1 minute .*wait 1 of 4/.test(l)),
    lines.join('\n'),
  );
  assert.ok(
    lines.some((l) => /BUI-1: cannot fetch remote origin .*; waiting 2 minutes .*wait 2 of 4/.test(l)),
    lines.join('\n'),
  );
});

test('REQ-CHAIN-7 a network outage past the last wait stops the chain with exit 3 and keeps the remaining cards', async () => {
  const { repo, stateFile } = setup();
  const { runCard, calls } = runner({ 'BUI-2': [unreachable] });
  const c = clock();
  const lines = [];
  const result = await chain({
    repo,
    steps: steps('BUI-1', 'BUI-2', 'BUI-3'),
    runCard,
    ship,
    memory: () => 90,
    ...c,
    log: (l) => lines.push(l),
    stateFile,
  });
  assert.deepEqual(NETWORK_WAITS_MIN, [1, 2, 4, 8]);
  assert.deepEqual(c.waits, [1 * MIN, 2 * MIN, 4 * MIN, 8 * MIN]);
  assert.deepEqual(calls, ['BUI-1', 'BUI-2', 'BUI-2', 'BUI-2', 'BUI-2', 'BUI-2']);
  assert.equal(result.exitCode, 3);
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.deepEqual(state.built, ['BUI-1']);
  assert.deepEqual(state.failed, []);
  assert.deepEqual(state.remaining, ['BUI-2', 'BUI-3']);
  assert.ok(
    lines.some((l) => /BUI-2: stopped \(network\)/.test(l)),
    lines.join('\n'),
  );
});

test('REQ-CHAIN-7 a non-network failure is not retried', async () => {
  const other = [
    { code: 1, signal: null, output: 'keel: BUI-1: failed (gate: tests red)\n' },
    // exit 4 but not a network loss: origin has no default branch.
    {
      code: 4,
      signal: null,
      output: 'keel: run stopped: cannot fetch remote origin (/x/r): it has no default branch; pass --base <ref> to use a local ref\n',
    },
    // the network line with another exit code is not a network stop of keel run.
    { code: 1, signal: null, output: 'keel: run stopped: network unreachable (api.linear.app: ETIMEDOUT)\nkeel: STOPPED (error) later\n' },
  ];
  for (const r of other) {
    const { repo, stateFile } = setup();
    const { runCard, calls } = runner({ 'BUI-1': [r] });
    const c = clock();
    const result = await chain({ repo, steps: steps('BUI-1', 'BUI-2'), runCard, ship, memory: () => 90, ...c, log: () => {}, stateFile });
    assert.deepEqual(calls, ['BUI-1', 'BUI-2'], r.output);
    assert.deepEqual(c.waits, [], r.output);
    assert.equal(result.exitCode, 1, r.output);
    assert.deepEqual(result.state.failed, ['BUI-1'], r.output);
  }
});
