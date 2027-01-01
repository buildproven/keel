import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate, repairLines } from '../src/gate.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

// A bug card for tests and docs (nightstack BUI-2595: a wrong pin in tests/server.test.ts, with a doc) cannot fail the
// red proof: the overlay carries the fixed tests onto base, and the doc, which the overlay leaves on base, is read by
// no test that passed there. The gate fails it as before, but with the test-only repair, not the plain one (BUI-2826).

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-redproof-testsonly-');
});

const FILES = {
  'src/add.js': 'export const add = (a, b) => a + b;\n',
  'test/size.test.js': "import assert from 'node:assert';\nassert.ok(2 >= 1); // compares two constants\n",
};
const TEST = { 'test/size-sum.test.js': "import assert from 'node:assert';\nassert.strictEqual(1 + 1, 2);\n" };
const BUG = '# T-1: t\nkind: bug\nsize: S\n';

// The gate reads NODE_TEST_CONTEXT as "already inside a test run" and skips the nested runner; clear it for the call.
function gateOutsideNodeTest(args) {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    return gate(args);
  } finally {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
  }
}

function redProof(change, cardText = BUG) {
  const { dir, base } = fixtureRepo(FILES);
  commit(dir, change);
  const r = gateOutsideNodeTest({ repo: dir, base, card: parseCard(cardText), config: fixtureConfig() });
  return { red: r.results.find((x) => x.name === 'red-proof'), base };
}

test('REQ-GATE-3 a bug diff of test files and a markdown doc fails red proof as test-only, with the chore repair', () => {
  const { red, base } = redProof({ ...TEST, 'docs/NOTES.md': '# Notes\n\nThe sum pin is 2.\n' });
  assert.equal(red.pass, false);
  assert.equal(red.problems[0].rule, 'test-passes-on-base');
  assert.equal(red.problems[0].testOnly, true);
  const [line] = repairLines(red, base);
  assert.match(line, /test files only/);
  assert.match(line, /kind: chore/);
  assert.match(line, /KEEL_BLOCKED/);
});

test('REQ-GATE-3 a .txt or .rst doc beside the tests is prose too, so the diff stays test-only', () => {
  for (const doc of ['docs/notes.txt', 'docs/notes.rst']) {
    const { red } = redProof({ ...TEST, [doc]: 'The sum pin is 2.\n' });
    assert.equal(red.problems[0].rule, 'test-passes-on-base', doc);
    assert.equal(red.problems[0].testOnly, true, doc);
  }
});

test('REQ-GATE-3 a doc deleted beside the tests keeps the diff test-only', () => {
  const { dir, base } = fixtureRepo({ ...FILES, 'docs/OLD.md': '# Old\n' });
  commit(dir, { ...TEST, 'docs/OLD.md': null });
  const r = gateOutsideNodeTest({ repo: dir, base, card: parseCard(BUG), config: fixtureConfig() });
  const red = r.results.find((x) => x.name === 'red-proof');
  assert.equal(red.problems[0].rule, 'test-passes-on-base');
  assert.equal(red.problems[0].testOnly, true);
});

test('REQ-GATE-3 a doc plus a code file keeps the plain repair: the code may hold the fix', () => {
  const { red, base } = redProof({ ...TEST, 'docs/NOTES.md': '# Notes\n', 'src/extra.js': 'export const one = 1;\n' });
  assert.equal(red.problems[0].rule, 'test-passes-on-base');
  assert.equal(red.problems[0].testOnly, undefined);
  assert.match(repairLines(red, base)[0], /assert the behavior the card changes/);
});

test('REQ-GATE-3 a config file beside the tests and a doc is code, not prose', () => {
  const { red } = redProof({ ...TEST, 'docs/NOTES.md': '# Notes\n', 'config.json': '{"pin":2}\n' });
  assert.equal(red.problems[0].rule, 'test-passes-on-base');
  assert.equal(red.problems[0].testOnly, undefined);
});

test('REQ-GATE-3 a doc a new test reads still passes red proof: the overlay leaves the doc on base, so the test fails there', () => {
  const reader =
    "import assert from 'node:assert';\nimport { readFileSync } from 'node:fs';\nassert.match(readFileSync('docs/NOTES.md', 'utf8'), /pin is 2/);\n";
  const { dir, base } = fixtureRepo({ ...FILES, 'docs/NOTES.md': '# Notes\n\nThe pin is 1.\n' });
  commit(dir, { 'docs/NOTES.md': '# Notes\n\nThe pin is 2.\n', 'test/notes.test.js': reader });
  const r = gateOutsideNodeTest({ repo: dir, base, card: parseCard(BUG), config: fixtureConfig() });
  const red = r.results.find((x) => x.name === 'red-proof');
  assert.equal(red.pass, true, JSON.stringify(red.problems));
});

test('REQ-GATE-3 a chore card for tests and docs has no red proof', () => {
  const { dir, base } = fixtureRepo(FILES);
  commit(dir, { ...TEST, 'docs/NOTES.md': '# Notes\n' });
  const r = gateOutsideNodeTest({ repo: dir, base, card: parseCard('# T-1: t\nkind: chore\nsize: S\n'), config: fixtureConfig() });
  assert.equal(
    r.results.some((x) => x.name === 'red-proof'),
    false,
  );
});
