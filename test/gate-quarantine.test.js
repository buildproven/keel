import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { loadConfig, parseCard } from '../src/config.js';
import { gate, stageLine } from '../src/gate.js';
import { BUGGY, FIXED_SRC, commit, fixtureRepo, tmp } from './helpers.js';

const card = parseCard('# T-9: tidy add\nkind: chore\nsize: S\nallowEdits: keel.json\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const FLAKY = { 'test/flaky.test.js': "import assert from 'node:assert';\nassert.ok(true);\n" };
const OTHER = { 'test/other.test.js': "import assert from 'node:assert';\nassert.ok(true);\n" };

/** A recorded `node --test` failure of one test in `file`, as node 24 prints it. */
const recorded = (file) =>
  `✖ flaky (0.405958ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1\n\n✖ failing tests:\n\ntest at ${file}:3:1\n✖ flaky (0.405958ms)\n  AssertionError [ERR_ASSERTION]: flaky failed\n      at TestContext.<anonymous> (file:///repo/${file}:3:28)\n`;
/** A test command that prints the recorded failures of `files` and exits 1, on every run. */
const failing = (files) => ({ 'fixtures/fail.out': files.map(recorded).join('\n') });
const COMMAND = 'cat fixtures/fail.out; exit 1';

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const keelJson = (quarantine) =>
  JSON.stringify({ checks: { test: COMMAND }, testCommand: COMMAND, review: false, lastResort: [], ...(quarantine ? { quarantine } : {}) });

/** A repo whose base holds keel.json with `quarantine` and the recorded failure of `files`; head fixes add(). */
function repo({ quarantine, files = ['test/flaky.test.js'], headQuarantine = null }) {
  const { dir } = fixtureRepo({ ...BUGGY, ...FLAKY, ...OTHER });
  const base = commit(dir, { 'keel.json': keelJson(quarantine), ...failing(files) }, 'policy');
  commit(dir, { ...FIXED_SRC, ...(headQuarantine ? { 'keel.json': keelJson(headQuarantine) } : {}) });
  return { dir, base };
}
const run = ({ dir, base }) => gate({ repo: dir, base, card, config: loadConfig(dir, base), receiptDir: tmp('keel-receipts-') });
const stage = (r) => r.results.find((s) => s.name === 'test');

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

test('REQ-GATE-115 a head test step that fails twice only in a quarantined file passes marked quarantined', () => {
  const entry = { file: 'test/flaky.test.js', card: 'T-1', until: day(7) };
  const r = run(repo({ quarantine: [entry] }));
  const s = stage(r);
  assert.equal(s.pass, true, JSON.stringify(r.results, null, 2));
  assert.deepEqual(s.problems, []);
  assert.deepEqual(s.quarantined, [entry]);
  assert.equal(stageLine(s), `PASS test (quarantined: test/flaky.test.js T-1 until ${entry.until}) (scope: full: no-files-command)`);
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  assert.deepEqual(r.results.find((x) => x.name === 'test').quarantined, [entry], 'the receipt result lists the entry');
});

test('REQ-GATE-115 an entry whose until is past does not quarantine the failure', () => {
  const r = run(repo({ quarantine: [{ file: 'test/flaky.test.js', card: 'T-1', until: day(-1) }] }));
  const s = stage(r);
  assert.equal(s.pass, false);
  assert.equal(s.quarantined, undefined);
  assert.equal(r.pass, false);
});

test('REQ-GATE-115 a failure that also names a file not in the list fails', () => {
  const r = run(
    repo({ quarantine: [{ file: 'test/flaky.test.js', card: 'T-1', until: day(7) }], files: ['test/flaky.test.js', 'test/other.test.js'] }),
  );
  const s = stage(r);
  assert.equal(s.pass, false);
  assert.equal(s.quarantined, undefined);
  assert.equal(r.pass, false);
});

test('REQ-GATE-115 a failure that names no test file fails though the list is set', () => {
  const { dir } = fixtureRepo({ ...BUGGY, ...FLAKY });
  const base = commit(dir, {
    'keel.json': keelJson([{ file: 'test/flaky.test.js', card: 'T-1', until: day(7) }]),
    'fixtures/fail.out': 'something broke\n',
  });
  commit(dir, FIXED_SRC);
  const s = stage(run({ dir, base }));
  assert.equal(s.pass, false);
  assert.equal(s.quarantined, undefined);
});

test('REQ-GATE-115 a quarantine list on the head branch only is ignored', () => {
  const r = run(repo({ quarantine: null, headQuarantine: [{ file: 'test/flaky.test.js', card: 'T-1', until: day(7) }] }));
  const s = stage(r);
  assert.equal(s.pass, false, JSON.stringify(r.results, null, 2));
  assert.equal(s.quarantined, undefined);
  assert.equal(r.pass, false);
});

test('REQ-GATE-115 a bad quarantine entry fails the config load naming the field', () => {
  const { dir } = fixtureRepo();
  const bad = (quarantine) => commit(dir, { 'keel.json': JSON.stringify({ checks: { test: 'true' }, testCommand: 'true', quarantine }) });
  assert.throws(() => loadConfig(dir, bad([{ file: 3 }])), /quarantine.*"file"/);
  assert.throws(() => loadConfig(dir, bad([{ file: 'test/a.test.js', until: day(7) }])), /quarantine.*"card"/);
  assert.throws(() => loadConfig(dir, bad([{ file: 'test/a.test.js', card: 'T-1', until: '2026-13-40' }])), /quarantine.*"until"/);
  assert.throws(() => loadConfig(dir, bad([{ file: '/abs/a.test.js', card: 'T-1', until: day(7) }])), /quarantine.*"file"/);
  assert.throws(() => loadConfig(dir, bad([{ file: 'test/a.test.js', card: 'T-1', until: day(7), why: 'x' }])), /quarantine.*why/);
  assert.throws(() => loadConfig(dir, bad({ file: 'test/a.test.js' })), /"quarantine" must be/);
});
