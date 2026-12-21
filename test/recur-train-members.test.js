import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { recurring } from '../src/recur.js';
import { FIXED_SRC, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const NOW = new Date('2026-12-21T12:00:00Z');
const daysAgo = (d) => new Date(NOW.getTime() - d * 86400000).toISOString();
let n = 0;
const head = () => (n++).toString(16).padStart(40, '0');

/** A receipt that failed `locked existing-test-changed`, with the train's `members` when given. */
const locked = (card, at, members) => ({
  version: 3,
  card,
  head: head(),
  base: '0'.repeat(40),
  pass: false,
  at,
  results: [{ name: 'locked', pass: false, problems: [{ rule: 'existing-test-changed' }] }],
  ...(members ? { members } : {}),
});

const CLS = 'locked existing-test-changed';
const ONE_BRANCH = ['keel/BUI-2570'];
// One branch that failed in three trains and their bisect steps (BUI-2686).
const trains = () => [
  locked('train-2026-12-13-1', daysAgo(8), ONE_BRANCH),
  locked('train-2026-12-13-2', daysAgo(8), ONE_BRANCH),
  locked('train-2026-12-13-3', daysAgo(8), ONE_BRANCH),
  locked('train-2026-12-13-1-bisect-1', daysAgo(8), ONE_BRANCH),
  locked('train-2026-12-13-2-bisect-1', daysAgo(8), ONE_BRANCH),
];

test('REQ-LED-20 receipts of one member branch in three trains and two bisects count as 1 card, not 5', () => {
  // 5 gates of 1 card: a one-branch failure does not recur.
  assert.deepEqual(recurring(trains(), { now: NOW }), []);
  // With one more card the class recurs, and the trains add exactly 1 card to it.
  const [row] = recurring([...trains(), locked('BUI-9', daysAgo(1))], { now: NOW });
  assert.equal(row.cls, CLS);
  assert.equal(row.gates, 6);
  assert.equal(row.cards, 2);
});

test('REQ-LED-20 a receipt with no members, or a members field that names no branch, counts its card id as before', () => {
  const rows = [
    locked('train-2026-12-13-1', daysAgo(2)),
    locked('train-2026-12-13-1-bisect-1', daysAgo(2), []),
    locked('BUI-7', daysAgo(1), 'keel/BUI-7'), // not a list: legacy or forged, read as no members
    locked('BUI-8', daysAgo(1), [42, '']),
  ];
  const [row] = recurring(rows, { now: NOW });
  assert.equal(row.cls, CLS);
  assert.equal(row.cards, 4);
});

test('REQ-LED-20 a train receipt counts each of its member branches, once per branch', () => {
  const rows = [
    locked('train-2026-12-20-1', daysAgo(1), ['keel/BUI-1', 'feat/b']),
    locked('train-2026-12-20-1-bisect-1', daysAgo(1), ['keel/BUI-1']),
    locked('feat/b', daysAgo(1)),
  ];
  const [row] = recurring(rows, { now: NOW });
  assert.equal(row.gates, 3);
  assert.equal(row.cards, 2);
});

test("REQ-LED-20 a keel/<ID> member counts as card <ID>, the card id of that card's own run and gate receipts", () => {
  // BUI-1 failed its own gate at tier 0, then the same class in a train and its bisect: one card, so it does not recur.
  const rows = [
    locked('BUI-1', daysAgo(3)),
    locked('train-2026-12-20-1', daysAgo(1), ['keel/BUI-1']),
    locked('train-2026-12-20-1-bisect-1', daysAgo(1), ['keel/BUI-1']),
  ];
  assert.deepEqual(recurring(rows, { now: NOW }), []);
  const [row] = recurring([...rows, locked('BUI-2', daysAgo(1))], { now: NOW });
  assert.equal(row.gates, 4);
  assert.equal(row.cards, 2);
});

const trainCard = (members) =>
  parseCard(`# T-1: merge train\nkind: bug\nsize: S\n\n## Members\n\n${members}\n\n## keel/BUI-1: a fix\n\n- not a member\n`);

test('REQ-GATE-97 a gate on a combined card with a Members list records the member branches in its receipt', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC });
  const receiptDir = tmp('keel-receipts-');
  const r = gate({ repo: dir, base, card: trainCard('- keel/BUI-1\n- feat/b'), config: fixtureConfig(), receiptDir });
  assert.deepEqual(r.members, ['keel/BUI-1', 'feat/b']);
  const [file] = readdirSync(receiptDir);
  assert.deepEqual(JSON.parse(readFileSync(join(receiptDir, file), 'utf8')).members, ['keel/BUI-1', 'feat/b']);
});

test('REQ-GATE-97 a card with no Members list, or an empty one, writes no members field', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC });
  const plain = gate({ repo: dir, base, card: parseCard('# T-1: test card\nkind: bug\nsize: S\n'), config: fixtureConfig() });
  assert.equal('members' in plain, false);
  const empty = gate({ repo: dir, base, card: trainCard(''), config: fixtureConfig() });
  assert.equal('members' in empty, false);
});
