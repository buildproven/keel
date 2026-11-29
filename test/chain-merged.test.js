import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chain } from '../src/chain.js';
import { commit, fixtureRepo, g, tmp } from './helpers.js';

const built = (id) => ({ code: 0, signal: null, output: `keel: ${id}: inReview\n` });
const runCard = async (id) => built(id);
const steps = (...ids) => ids.map((id) => ({ id }));
const readState = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** A stub `ship` that answers each call from its queue (the last answer repeats) and records the branches it got. */
function shipper(...answers) {
  const calls = [];
  const ship = async (repo, branches) => {
    calls.push(branches);
    return answers.length > 1 ? answers.shift() : answers[0];
  };
  return { ship, calls };
}

const run = (over) => {
  const lines = [];
  return chain({ runCard, memory: () => 90, sleep: async () => {}, now: () => 0, log: (l) => lines.push(l), ...over }).then((r) => ({
    ...r,
    lines,
  }));
};

/**
 * A repo with a bare origin whose `main` contains the heads of the `merged` cards' `keel/<id>` branches; the `open`
 * cards' branches are not in it.
 */
function repoWith({ merged = [], open = [] }) {
  const { dir: repo } = fixtureRepo();
  const origin = tmp('keel-origin-');
  g(origin, 'init', '-q', '--bare');
  g(repo, 'remote', 'add', 'origin', origin);
  for (const id of merged) {
    g(repo, 'checkout', '-q', '-b', `keel/${id}`, 'main');
    commit(repo, { [`${id}.txt`]: `${id}\n` }, `feat: ${id}`);
    g(repo, 'checkout', '-q', 'main');
    g(repo, 'merge', '-q', '--no-ff', '-m', `merge ${id}`, `keel/${id}`);
  }
  g(repo, 'push', '-q', 'origin', 'main');
  for (const id of open) {
    g(repo, 'checkout', '-q', '-b', `keel/${id}`, 'main');
    commit(repo, { [`${id}.txt`]: `${id}\n` }, `feat: ${id}`);
    g(repo, 'checkout', '-q', 'main');
  }
  return { repo, stateFile: join(tmp('keel-chain-state-'), 'chain', 'repo.json') };
}

test('REQ-CHAIN-8 a ship that exits 1 after it merged some branches keeps only the branches it did not merge', async () => {
  const dir = tmp('keel-chain-');
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const stateFile = join(dir, 'state', 'chain', 'repo.json');
  const partShip = {
    code: 1,
    signal: null,
    output: [
      'ship: train PR https://github.com/o/r/pull/192',
      'ship: merged https://github.com/o/r/pull/192 at abc123',
      'ship: MERGED keel/BUI-1, keel/BUI-2, keel/BUI-4 via https://github.com/o/r/pull/192',
      'ship: SKIPPED keel/BUI-3: merge conflict with the train',
      '',
    ].join('\n'),
  };
  const { ship, calls } = shipper(partShip, {
    code: 0,
    signal: null,
    output: 'ship: MERGED keel/BUI-3 via https://github.com/o/r/pull/193\n',
  });
  const first = await run({ repo, steps: steps('BUI-1', 'BUI-2', 'BUI-3', 'BUI-4'), ship, stateFile });
  assert.deepEqual(calls, [['keel/BUI-1', 'keel/BUI-2', 'keel/BUI-3', 'keel/BUI-4']]);
  assert.equal(first.exitCode, 1);
  assert.deepEqual(first.state.pending, ['BUI-3']);
  assert.deepEqual(readState(stateFile).pending, ['BUI-3']);
  assert.ok(
    first.lines.some((l) => /ship failed \(exit 1\); keel\/BUI-3 stay queued/.test(l)),
    first.lines.join('\n'),
  );

  // The next chain of the same list ships only the branch that did not merge.
  const second = await run({ repo, steps: steps('BUI-1', 'BUI-2', 'BUI-3', 'BUI-4'), ship, stateFile });
  assert.deepEqual(calls[1], ['keel/BUI-3']);
  assert.equal(second.exitCode, 0);
  assert.deepEqual(second.state.pending, []);
});

test('REQ-CHAIN-8 a ship that fails with no merged line keeps every branch queued', async () => {
  const dir = tmp('keel-chain-');
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const { ship } = shipper({ code: 1, signal: null, output: 'ship: BLOCKED every member fails alone\n' });
  const r = await run({ repo, steps: steps('BUI-1', 'BUI-2'), ship, stateFile: join(dir, 'state.json') });
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.state.pending, ['BUI-1', 'BUI-2']);
});

test('REQ-CHAIN-8 a queued branch whose head is already in the base is dropped and not passed to ship', async () => {
  const { repo, stateFile } = repoWith({ merged: ['BUI-1'], open: ['BUI-2'] });
  const { ship, calls } = shipper({ code: 1, signal: null, output: 'ship: SKIPPED keel/BUI-2: merge conflict\n' });
  // BUI-5 has no local branch: the chain cannot tell, so ship gets it and reports it.
  const r = await run({ repo, steps: steps('BUI-1', 'BUI-2', 'BUI-5'), ship, stateFile });
  assert.deepEqual(calls, [['keel/BUI-2', 'keel/BUI-5']]);
  assert.ok(r.lines.includes('chain: keel/BUI-1 already merged; dropped'), r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => /keel\/BUI-[25] already merged/.test(l)), r.lines.join('\n'));
  assert.deepEqual(r.state.pending, ['BUI-2', 'BUI-5']);
  assert.deepEqual(readState(stateFile).pending, ['BUI-2', 'BUI-5']);
});

test('REQ-CHAIN-8 when every queued branch is already merged, ship does not run', async () => {
  const { repo, stateFile } = repoWith({ merged: ['BUI-1', 'BUI-2'] });
  const { ship, calls } = shipper({ code: 1, signal: null, output: '' });
  const r = await run({ repo, steps: steps('BUI-1', 'BUI-2'), ship, stateFile });
  assert.deepEqual(calls, []);
  assert.ok(r.lines.includes('chain: keel/BUI-1 already merged; dropped'), r.lines.join('\n'));
  assert.ok(r.lines.includes('chain: keel/BUI-2 already merged; dropped'), r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => l.startsWith('chain: ship ')), r.lines.join('\n'));
  assert.equal(r.exitCode, 0);
  assert.deepEqual(readState(stateFile).pending, []);
});
