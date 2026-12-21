import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { DEFAULTS, parseCard } from '../src/config.js';
import { gate, repairLines } from '../src/gate.js';
import { cardFromIssue } from '../src/linear.js';
import { poll, queueFollowUps } from '../src/poll.js';
import { FIXED_SRC, commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

// A fix that is in the tests themselves cannot fail the red proof: overlaying the fixed tests on base carries the fix.
// 2026-12-07..21: 7 of the 11 `red-proof test-passes-on-base` cards were this (nightstack BUI-2588, BUI-2595 filed by
// keel poll from review findings on test files; keel BUI-2637 and machine-setup BUI-2662 hand-written with test paths
// only; machine-setup PR #261 and the games offline-spec train gated as bug).

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-testonly-state-');
});

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;
const FILES = {
  'src/add.js': 'export const add = (a, b) => a + b;\n',
  'test/size.test.js': "import assert from 'node:assert';\nassert.ok(2 >= 1); // compares two constants\n",
};

function fakeClient() {
  const created = [];
  let next = 700;
  return {
    created,
    listIssues: async () => [],
    comment: async () => {},
    stateType: async () => 'completed',
    createIssue: async (sourceId, fields) => {
      created.push({ id: `BUI-${next++}`, sourceId, fields });
      return `BUI-${next - 1}`;
    },
  };
}

async function filed(findings) {
  const { dir } = fixtureRepo(FILES);
  queueFollowUps(dir, 'BUI-7', findings, g(dir, 'rev-parse', 'HEAD'), null);
  const client = fakeClient();
  await poll({ repo: dir, project: 'keel', client, config: { ...DEFAULTS }, runFn: () => assert.fail('no run'), limit: 0 });
  return client.created.map((c) => c.fields.description);
}

test('REQ-LINEAR-29 a bug finding cited in a test file is filed as a chore that may edit that test, not a bug no red proof can pass', async () => {
  const [d] = await filed([
    { kind: 'bug', title: 'Review: the size assertion compares two test constants', detail: 'low test/size.test.js:2' },
  ]);
  assert.match(d, /```keel\nkind: chore\nsize: S\npaths: test\/\*\*, .*\nallowEdits: test\/size\.test\.js\n```/s);
  assert.match(d, /The fix is in `test\/size\.test\.js` itself, so no red proof can fail on base/);
  assert.match(
    d,
    /## Acceptance\n\n- \[ \] `test\/size\.test\.js` checks what the finding names and passes; no assertion is removed or weakened\./,
  );
  const card = cardFromIssue({ id: 'BUI-700', title: 't', description: d, labels: [], estimate: null });
  assert.equal(card.kind, 'chore');
  assert.deepEqual(card.allowEdits, ['test/size.test.js']);
});

test('REQ-LINEAR-29 a bug finding cited in a source file stays a bug with a red proof', async () => {
  const [d] = await filed([{ kind: 'bug', title: 'add() ignores a third operand', detail: 'src/add.js:1' }]);
  assert.match(d, /```keel\nkind: bug\n/);
  assert.doesNotMatch(d, /allowEdits/);
});

function cardFile(text) {
  const file = join(tmp('keel-card-'), 'BUI-9.md');
  writeFileSync(file, text);
  return file;
}
const checkCard = (dir, kind, paths) =>
  spawnSync(
    process.execPath,
    [
      BIN,
      'check-card',
      cardFile(`# BUI-9: fix the test\nkind: ${kind}\nsize: S\npaths: ${paths}\n\n## Requirements\n\n- REQ-1: x.\n`),
      '--repo',
      dir,
      '--base',
      'HEAD',
    ],
    { encoding: 'utf8', env: { ...process.env } },
  );

test('REQ-CARD-12 check-card fails a bug or feature card whose every path is a test file', () => {
  const { dir } = fixtureRepo(FILES);
  for (const paths of ['test/size.test.js', 'test/size.test.js, test/helpers.js', 'tests/**']) {
    const r = checkCard(dir, 'bug', paths);
    assert.equal(r.status, 1, `${paths}: ${r.stderr}`);
    assert.ok(r.stderr.includes('every path is a test file'), r.stderr);
    assert.ok(r.stderr.includes('kind: chore'), r.stderr);
  }
  assert.equal(checkCard(dir, 'feature', 'test/new.test.js (new)').status, 1);
  assert.equal(checkCard(dir, 'bug', 'src/add.js, test/new.test.js (new)').status, 0, 'a code path can take the fix');
  // A doc the new test reads may hold the fix, and the red proof leaves prose on base, so it can fail there.
  assert.equal(checkCard(dir, 'bug', 'docs/DESIGN.md (new), test/new.test.js (new)').status, 0, 'a prose path can take the fix');
  assert.equal(checkCard(dir, 'chore', 'test/size.test.js').status, 0, 'a chore has no red proof');
  // keel poll's card for tests red on base (REQ-POLL-1) allows each one; the gate proves it as base-red-fixed (REQ-GATE-52).
  assert.equal(checkCard(dir, 'bug', 'test/size.test.js\nallowEdits: test/size.test.js').status, 0, 'a base-red fix card');
});

function gateOutsideNodeTest(args) {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    return gate(args);
  } finally {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
  }
}

test('REQ-GATE-3 a bug diff that changes only test files fails red proof with a repair that names the card kind to use', () => {
  const { dir, base } = fixtureRepo(FILES);
  commit(dir, { 'test/size-sum.test.js': "import assert from 'node:assert';\nassert.strictEqual(1 + 1, 2);\n" });
  const r = gateOutsideNodeTest({ repo: dir, base, card: parseCard('# T-1: t\nkind: bug\nsize: S\n'), config: fixtureConfig() });
  const red = r.results.find((x) => x.name === 'red-proof');
  assert.equal(red.pass, false);
  assert.equal(red.problems[0].rule, 'test-passes-on-base');
  assert.equal(red.problems[0].testOnly, true);
  const [line] = repairLines(red, base);
  assert.match(line, /test files only/);
  assert.match(line, /kind: chore/);
  assert.match(line, /KEEL_BLOCKED/);
});

test('REQ-GATE-3 a bug diff with a code change keeps the plain repair', () => {
  const { dir, base } = fixtureRepo({ ...FILES, 'src/add.js': 'export const add = (a, b) => a - b;\n' });
  commit(dir, { ...FIXED_SRC, 'test/add.test.js': "import assert from 'node:assert';\nassert.ok(true);\n" });
  const r = gateOutsideNodeTest({ repo: dir, base, card: parseCard('# T-1: t\nkind: bug\nsize: S\n'), config: fixtureConfig() });
  const red = r.results.find((x) => x.name === 'red-proof');
  assert.equal(red.problems[0].rule, 'test-passes-on-base');
  assert.equal(red.problems[0].testOnly, undefined);
  assert.match(repairLines(red, base)[0], /assert the behavior the card changes/);
});
