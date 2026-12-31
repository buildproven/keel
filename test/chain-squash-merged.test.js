import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { commit, fixtureRepo, g, tmp } from './helpers.js';

// ship.js reads SHIP_STATE_DIR once when it loads, so its results.jsonl is a temp one only if it is set before the import.
const SHIP_STATE = tmp('keel-ship-state-');
process.env.SHIP_STATE_DIR = SHIP_STATE;
const { chain } = await import('../src/chain.js');

const runCard = async (id) => ({ code: 0, signal: null, output: `keel: ${id}: inReview\n` });
const steps = (...ids) => ids.map((id) => ({ id }));
const readState = (file) => JSON.parse(readFileSync(file, 'utf8'));

function shipper() {
  const calls = [];
  const ship = async (repo, branches) => {
    calls.push(branches);
    return { code: 0, signal: null, output: '' };
  };
  return { ship, calls };
}

const run = (over) => {
  const lines = [];
  return chain({
    runCard,
    memory: () => 90,
    sleep: async () => {},
    now: () => 0,
    log: (l) => lines.push(l),
    unqueue: () => {},
    ...over,
  }).then((r) => ({ ...r, lines }));
};

/**
 * A repo with a bare origin and two pending branches, `keel/BUI-1` and `keel/BUI-2`. BUI-1 is merged into `main` by
 * squash, as `keel ship` merges a train, so its head is not an ancestor of `origin/main`; `train` is the train head
 * that holds it. A ship row for the repo is written with `row(train)`.
 */
function squashRepo() {
  const { dir: repo } = fixtureRepo();
  const origin = tmp('keel-origin-');
  g(origin, 'init', '-q', '--bare');
  g(repo, 'remote', 'add', 'origin', origin);
  for (const id of ['BUI-1', 'BUI-2']) {
    g(repo, 'checkout', '-q', '-b', `keel/${id}`, 'main');
    commit(repo, { [`${id}.txt`]: `${id}\n` }, `feat: ${id}`);
    g(repo, 'checkout', '-q', 'main');
  }
  g(repo, 'checkout', '-q', '-b', 'train/2026-12-31-4', 'main');
  g(repo, 'merge', '-q', '--no-ff', '-m', 'merge keel/BUI-1', 'keel/BUI-1');
  const train = g(repo, 'rev-parse', 'HEAD');
  g(repo, 'checkout', '-q', 'main');
  g(repo, 'merge', '-q', '--squash', 'train/2026-12-31-4');
  g(repo, 'commit', '-q', '-m', 'feat: merge train 2026-12-31-4 (1 PR)');
  g(repo, 'branch', '-q', '-D', 'train/2026-12-31-4');
  g(repo, 'push', '-q', 'origin', 'main');
  g(repo, 'remote', 'set-head', 'origin', 'main');
  assert.notEqual(g(repo, 'merge-base', 'keel/BUI-1', 'origin/main'), g(repo, 'rev-parse', 'keel/BUI-1'));
  const row = (over = {}) => {
    const dir = join(SHIP_STATE, basename(repo));
    mkdirSync(dir, { recursive: true });
    const r = {
      at: '2026-12-31T10:00:00.000Z',
      base: 'main',
      train: '2026-12-31-4',
      outcome: 'merged',
      members: ['keel/BUI-1'],
      pr: 'https://github.com/o/r/pull/244',
      sha: train,
      ...over,
    };
    appendFileSync(join(dir, 'results.jsonl'), `${JSON.stringify(r)}\n`);
  };
  return { repo, train, row, stateFile: join(tmp('keel-chain-state-'), 'chain', 'repo.json') };
}

test('REQ-CHAIN-29 a pending branch another ship merged by squash is dropped and not passed to ship', async () => {
  const { repo, row, stateFile } = squashRepo();
  row({ members: [{ branch: 'keel/BUI-1', prevents: 'scope' }, 'keel/BUI-9'] });
  const { ship, calls } = shipper();
  const r = await run({ repo, steps: steps('BUI-1', 'BUI-2'), ship, stateFile });
  assert.deepEqual(calls, [['keel/BUI-2']]);
  assert.ok(r.lines.includes('chain: keel/BUI-1 already merged; dropped'), r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => /keel\/BUI-2 already merged/.test(l)), r.lines.join('\n'));
  assert.equal(r.exitCode, 0);
  assert.deepEqual(readState(stateFile).pending, []);
});

test('REQ-CHAIN-29 a commit added to the merged branch afterwards keeps the card in the ship', async () => {
  const { repo, row, stateFile } = squashRepo();
  row();
  g(repo, 'checkout', '-q', 'keel/BUI-1');
  commit(repo, { 'BUI-1-more.txt': 'more\n' }, 'fix: BUI-1 after the merge');
  g(repo, 'checkout', '-q', 'main');
  const { ship, calls } = shipper();
  const r = await run({ repo, steps: steps('BUI-1', 'BUI-2'), ship, stateFile });
  assert.deepEqual(calls, [['keel/BUI-1', 'keel/BUI-2']]);
  assert.ok(!r.lines.some((l) => /already merged/.test(l)), r.lines.join('\n'));
});

test('REQ-CHAIN-29 a merged row whose sha the repository does not have keeps the card in the ship', async () => {
  const { repo, row, stateFile } = squashRepo();
  row({ sha: 'f'.repeat(40) });
  const { ship, calls } = shipper();
  const r = await run({ repo, steps: steps('BUI-1', 'BUI-2'), ship, stateFile });
  assert.deepEqual(calls, [['keel/BUI-1', 'keel/BUI-2']]);
  assert.ok(!r.lines.some((l) => /already merged/.test(l)), r.lines.join('\n'));
});

test('REQ-CHAIN-29 a row with outcome failed changes nothing', async () => {
  const { repo, row, stateFile } = squashRepo();
  row({ outcome: 'failed' });
  const { ship, calls } = shipper();
  const r = await run({ repo, steps: steps('BUI-1', 'BUI-2'), ship, stateFile });
  assert.deepEqual(calls, [['keel/BUI-1', 'keel/BUI-2']]);
  assert.ok(!r.lines.some((l) => /already merged/.test(l)), r.lines.join('\n'));
});
