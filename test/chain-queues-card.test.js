import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard as parseKeelCard } from '../src/config.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

// ship.js reads SHIP_STATE_DIR once when it loads, so the queue goes to a temp dir only if it is set before the import.
const SHIP_STATE = tmp('keel-ship-state-');
process.env.SHIP_STATE_DIR = SHIP_STATE;
process.env.KEEL_STATE_DIR = tmp('keel-state-');
const { chain, queueCardText, shipQueue } = await import('../src/chain.js');
const { parseCard, shipCli } = await import('../src/ship.js');
const { builtCardFile, readBuiltCard, run } = await import('../src/run.js');

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const tier = (mode) => ({ provider: 'exec', model: `exec-${mode}`, effort: 'low', command: ['node', FAKE, mode], family: 'exec' });

/** The card record `keel run` leaves for a built card (REQ-CHAIN-22). */
const record = (over = {}) => ({
  id: 'BUI-1',
  title: 'BUI-1: Crop stacks to the common rectangle',
  kind: 'bug',
  size: 'M',
  paths: ['src/crop.js', 'test/crop.test.js'],
  newPaths: ['test/crop.test.js'],
  allowEdits: ['test/a.test.js'],
  acceptance: [],
  heldOut: '/state/heldout/repo-1234abcd-BUI-1',
  text: '# BUI-1: Crop stacks to the common rectangle\nkind: bug\nsize: S\n\n## Requirements\n\n- REQ-CROP-1: crop shall keep the common rectangle.\n',
  ...over,
});

/** A chain of one card whose fake run reports `card`, with a fake queue and ship that record their calls in order. */
async function chainOne({ card = record(), queue } = {}) {
  const calls = [];
  const lines = [];
  const result = await chain({
    repo: tmp('keel-chain-repo-'),
    steps: [{ id: 'BUI-1' }],
    runCard: async (id) => ({ code: 0, signal: null, output: `keel: ${id}: inReview\n`, card }),
    queue: (...args) => {
      calls.push(['queue', ...args]);
      if (queue) queue(...args);
    },
    ship: async (repo, branches) => {
      calls.push(['ship', repo, branches]);
      return { code: 0, signal: null, output: '' };
    },
    memory: () => 90,
    sleep: async () => {},
    now: () => 0,
    log: (l) => lines.push(l),
    stateFile: join(tmp('keel-chain-state-'), 'chain.json'),
  });
  return { result, calls, lines };
}

test('REQ-CHAIN-22 queues the built branch with its card before ship', async () => {
  const { result, calls } = await chainOne();
  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['queue', 'ship'],
  );
  const [, , branch, cardText, title, body] = calls[0];
  assert.equal(branch, 'keel/BUI-1');
  const card = parseCard(cardText, 'queued.md');
  assert.deepEqual(card.allowEdits, ['test/a.test.js']);
  assert.equal(card.size, 'M');
  assert.equal(card.kind, 'bug');
  assert.deepEqual(card.paths, ['src/crop.js', 'test/crop.test.js (new)']);
  assert.equal(card.heldOut, '/state/heldout/repo-1234abcd-BUI-1');
  assert.match(cardText, /REQ-CROP-1: crop shall keep the common rectangle/);
  assert.equal(title, 'fix(BUI-1): Crop stacks to the common rectangle');
  assert.match(body, /Closes BUI-1/);
  assert.deepEqual(calls[1][2], ['keel/BUI-1']);
});

test('REQ-CHAIN-22 the queued card text is the parsed card, not the text the issue carried', () => {
  // The text says size S and has a keel block; the parse (and any approved edit) said M and test/b.test.js.
  const text = record().text.replace('## Requirements', '```keel\nallowEdits: test/old.test.js\n```\n\n## Requirements');
  const cardText = queueCardText(record({ text, allowEdits: ['test/a.test.js', 'test/b.test.js'], heldOut: null }));
  const card = parseCard(cardText, 'queued.md');
  assert.equal(card.size, 'M');
  assert.deepEqual(card.allowEdits, ['test/a.test.js', 'test/b.test.js']);
  assert.equal(card.heldOut, null);
  // Keel itself reads the same card: the train gate reads it again (REQ-SHIP-21).
  const keel = parseKeelCard(cardText, 'queued.md');
  assert.equal(keel.id, 'BUI-1');
  assert.deepEqual(keel.newPaths, ['test/crop.test.js']);
});

test('REQ-CHAIN-22 the PR title type follows the card kind', async () => {
  const titles = {};
  for (const kind of ['feature', 'bug', 'chore']) titles[kind] = (await chainOne({ card: record({ kind }) })).calls[0][4];
  assert.deepEqual(titles, {
    feature: 'feat(BUI-1): Crop stacks to the common rectangle',
    bug: 'fix(BUI-1): Crop stacks to the common rectangle',
    chore: 'chore(BUI-1): Crop stacks to the common rectangle',
  });
});

test('REQ-CHAIN-23 a queue that fails is logged and the branch still ships', async () => {
  const { result, calls, lines } = await chainOne({
    queue: () => {
      throw new Error('disk full');
    },
  });
  assert.ok(lines.includes('chain: could not queue keel/BUI-1 with its card: disk full'), lines.join('\n'));
  assert.deepEqual(calls.at(-1), ['ship', calls.at(-1)[1], ['keel/BUI-1']]);
  assert.equal(result.exitCode, 0);
});

test('REQ-CHAIN-23 a run that reports no card is logged and the branch still ships', async () => {
  const { calls, lines } = await chainOne({ card: null });
  assert.ok(lines.includes('chain: could not queue keel/BUI-1 with its card: keel run reported no card'), lines.join('\n'));
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['ship'],
  );
  assert.deepEqual(calls[0][2], ['keel/BUI-1']);
});

test('REQ-CHAIN-22 the default queue writes the entry keel ship add writes', () => {
  const { dir } = fixtureRepo();
  const cardText = queueCardText(record());
  const body = 'Built by keel chain.\n\nCloses BUI-1\n';
  shipQueue(dir, 'keel/BUI-1', cardText, 'fix(BUI-1): Crop stacks', body);
  // The same entry by hand, for another branch.
  const files = tmp('keel-ship-add-');
  writeFileSync(join(files, 'card.md'), cardText);
  writeFileSync(join(files, 'body.md'), body);
  assert.equal(shipCli(['add', dir, 'keel/BUI-2', join(files, 'card.md'), 'fix(BUI-1): Crop stacks', join(files, 'body.md')]), 0);

  const name = join(SHIP_STATE, basename(dir), 'queue'); // ship's queue of the repo, named after its primary checkout
  for (const slug of ['keel%2FBUI-1', 'keel%2FBUI-2'])
    for (const ext of ['.json', '.card.md', '.body.md']) assert.ok(existsSync(join(name, slug + ext)), `${slug}${ext} in ${name}`);
  const mine = JSON.parse(readFileSync(join(name, 'keel%2FBUI-1.json'), 'utf8'));
  const theirs = JSON.parse(readFileSync(join(name, 'keel%2FBUI-2.json'), 'utf8'));
  assert.deepEqual(Object.keys(mine).sort(), Object.keys(theirs).sort());
  assert.equal(mine.branch, 'keel/BUI-1');
  assert.equal(mine.title, theirs.title);
  assert.equal(readFileSync(mine.card, 'utf8'), readFileSync(theirs.card, 'utf8'));
  assert.equal(readFileSync(mine.body, 'utf8'), readFileSync(theirs.body, 'utf8'));
});

test('REQ-CHAIN-22 keel run records the card it built, and a run that does not pass leaves no record', () => {
  const { dir } = fixtureRepo();
  const card = parseKeelCard(
    '# T-7: fix add\nkind: bug\nsize: S\npaths: src/add.js, test/add.test.js (new)\nallowEdits: test/basic.test.js\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n',
  );
  const passed = run({ repo: dir, card, config: fixtureConfig({ tiers: [tier('good')] }) });
  assert.equal(passed.pass, true);
  const built = readBuiltCard(dir, 'T-7');
  assert.equal(built.id, 'T-7');
  assert.equal(built.title, 'T-7: fix add');
  assert.equal(built.kind, 'bug');
  assert.equal(built.size, 'S');
  assert.deepEqual(built.paths, ['src/add.js', 'test/add.test.js']);
  assert.deepEqual(built.newPaths, ['test/add.test.js']);
  assert.deepEqual(built.allowEdits, ['test/basic.test.js']);
  assert.equal(built.heldOut, null);
  assert.match(built.text, /REQ-ADD-1/);

  const other = fixtureRepo().dir;
  mkdirSync(dirname(builtCardFile(other, 'T-7')), { recursive: true });
  writeFileSync(builtCardFile(other, 'T-7'), JSON.stringify(record({ id: 'T-7' })));
  const failed = run({ repo: other, card, config: fixtureConfig({ tiers: [tier('crash')], maxAttempts: 1 }) });
  assert.equal(failed.pass, false);
  assert.equal(readBuiltCard(other, 'T-7'), null, 'a stale record of an earlier run is removed');
});
