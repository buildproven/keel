import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { loadConfig, parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { commit, fixtureRepo, g, tmp } from './helpers.js';

const BIN = resolve('bin/keel.js');
const card = parseCard('# T-1: fix b\nkind: bug\nsize: S\n\n## Requirements\n- REQ-B-1: b shall work.\n');

/**
 * The fixture's runner: it records the KEEL_CHANGED_PATHS it got (null when unset), its role (argv[2]), and where it ran
 * (`head`, `base`, or `overlay`: the base checkout with a new test file on it), one JSON file per run in $CP_LOG. On the
 * overlay it fails naming the new test files, so the red proof passes; elsewhere it exits 0 and prints nothing.
 */
const RUNNER = `import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const role = process.argv[2] ?? 'test';
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const added = readdirSync('test').filter((f) => f !== 'base.test.js');
const where = sha !== process.env.CP_BASE ? 'head' : added.length ? 'overlay' : 'base';
const value = Object.hasOwn(process.env, 'KEEL_CHANGED_PATHS') ? process.env.KEEL_CHANGED_PATHS : null;
const name = \`\${process.hrtime.bigint()}-\${process.pid}-\${role}.json\`;
writeFileSync(join(process.env.CP_LOG, name), JSON.stringify({ role, where, value }));
if (role === 'test' && where === 'overlay') {
  console.log(added.map((f) => \`FAILED test/\${f}\`).join('\\n'));
  process.exitCode = 1;
}
`;

// A base test whose text reaches every changed code path, so the REQ-GATE-103 `untested` trigger does not hold.
const BASE_TEST = "import '../src/b.js';\nimport '../src/c.js';\nimport '../src/d.js';\nimport '../src/e.js';\n";
const BASE = {
  'run.mjs': RUNNER,
  'src/b.js': 'export const b = 1;\n',
  'src/c.js': 'export const c = 1;\n',
  'src/d.js': 'export const d = 1;\n',
  'test/base.test.js': BASE_TEST,
};
const keelJson = (over = {}) =>
  JSON.stringify({
    checks: { test: 'node run.mjs test' },
    testCommand: 'node run.mjs test',
    testFilesCommand: 'node run.mjs test {files}',
    testScope: 'runner',
    review: false,
    lastResort: [],
    ...over,
  });
// The change of REQ-GATE-98: adds test/a.test.js, modifies src/b.js, deletes src/c.js, renames src/d.js to src/e.js.
const CHANGE = {
  'test/a.test.js': "import assert from 'node:assert';\nassert.ok(true);\n",
  'src/b.js': 'export const b = 2;\n',
  'src/c.js': null,
  'src/d.js': null,
  'src/e.js': 'export const d = 1;\n',
};
const EXPECTED = ['src/b.js', 'src/c.js', 'src/d.js', 'src/e.js', 'test/a.test.js'].join('\n');

let log;
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  log = tmp('keel-cp-log-');
  process.env.CP_LOG = log;
});
afterEach(() => {
  delete process.env.KEEL_CHANGED_PATHS;
  delete process.env.CP_BASE;
});

/** A repo whose base commit holds keel.json (`over`) and the fixture; returns { dir, base }. */
function repo(over = {}) {
  const { dir } = fixtureRepo(BASE);
  const base = commit(dir, { 'keel.json': keelJson(over) }, 'chore: policy');
  return { dir, base };
}

/** Commit `files` on a new branch from `from` and gate it against `base`. */
function gateChange({ dir, base }, files, { from = base, branch = 'change', cacheDir = null } = {}) {
  g(dir, 'checkout', '-q', '-B', branch, from);
  commit(dir, files, 'fix: b');
  process.env.CP_BASE = base;
  return gate({ repo: dir, base, card, config: loadConfig(dir, base), receiptDir: tmp('keel-receipts-'), cacheDir });
}

/** Every recorded run, then emptied, so the next gate's runs are its own. */
function runs() {
  const out = readdirSync(log)
    .sort()
    .map((f) => JSON.parse(readFileSync(join(log, f), 'utf8')));
  for (const f of readdirSync(log)) rmSync(join(log, f));
  return out;
}

const seen = (all, role, where) => all.filter((r) => r.role === role && r.where === where).map((r) => r.value);
const testStep = (r) => r.results.find((x) => x.name === 'test');
const show = (r) => JSON.stringify(r.results, null, 1);

test('REQ-GATE-98 the head test run, the base baseline and the overlay get the changed paths, sorted, one per line', () => {
  const r = gateChange(repo(), CHANGE);
  assert.equal(r.pass, true, show(r));
  const all = runs();
  for (const where of ['head', 'base', 'overlay']) {
    const values = seen(all, 'test', where);
    assert.ok(values.length, `no test run on ${where}: ${JSON.stringify(all)}`);
    for (const v of values) assert.equal(v, EXPECTED, `${where} run`);
  }
});

test('REQ-GATE-98 a branch behind base gets only its own changed paths, not the paths base gained', () => {
  const fx = repo();
  const fork = fx.base;
  g(fx.dir, 'checkout', '-q', 'main');
  const later = commit(fx.dir, { 'docs/later.md': 'base gained this\n', 'src/later.js': 'export const l = 1;\n' }, 'feat: later');
  const r = gateChange({ dir: fx.dir, base: later }, CHANGE, { from: fork });
  assert.equal(r.pass, true, show(r));
  const all = runs();
  for (const where of ['head', 'base', 'overlay']) for (const v of seen(all, 'test', where)) assert.equal(v, EXPECTED, `${where} run`);
});

test('REQ-GATE-98 with testScope full the test command runs with KEEL_CHANGED_PATHS unset', () => {
  const r = gateChange(repo({ testScope: 'full' }), CHANGE);
  assert.equal(r.pass, true, show(r));
  const values = runs().filter((x) => x.role === 'test');
  assert.ok(values.length);
  for (const v of values) assert.equal(v.value, null, `${v.where} run`);
  assert.equal(testStep(r).changedPaths, 'unset');
  assert.equal(testStep(r).changedPathsReason, 'full');
});

test('REQ-GATE-98 a changed lockfile (a full-suite trigger) runs the test command with KEEL_CHANGED_PATHS unset', () => {
  const lock = JSON.stringify({ name: 'x', lockfileVersion: 3, requires: true, packages: { '': { name: 'x' } } });
  const r = gateChange(repo(), { ...CHANGE, 'package-lock.json': `${lock}\n` });
  assert.equal(r.pass, true, show(r));
  const values = runs().filter((x) => x.role === 'test');
  assert.ok(values.length);
  for (const v of values) assert.equal(v.value, null, `${v.where} run`);
});

test('REQ-GATE-99 a normal change records changedPaths: 5 on the receipt test result', () => {
  const r = gateChange(repo(), CHANGE);
  assert.equal(testStep(r).changedPaths, 5, show(r));
  assert.equal(testStep(r).changedPathsReason, undefined);
});

test('REQ-GATE-99 a changed-path list over 65536 bytes leaves KEEL_CHANGED_PATHS unset with reason too-large', () => {
  const docs = Object.fromEntries(Array.from({ length: 320 }, (_, i) => [`docs/${'long-name-'.repeat(20)}${i}.md`, `doc ${i}\n`]));
  const r = gateChange(repo({ fullSuiteOverFiles: 1000 }), { ...CHANGE, ...docs });
  assert.equal(r.pass, true, show(r));
  const values = runs().filter((x) => x.role === 'test');
  assert.ok(values.length);
  for (const v of values) assert.equal(v.value, null, `${v.where} run`);
  assert.equal(testStep(r).changedPaths, 'unset');
  assert.equal(testStep(r).changedPathsReason, 'too-large');
});

test('REQ-GATE-99 a changed path with a newline leaves KEEL_CHANGED_PATHS unset with reason newline-in-path', () => {
  const r = gateChange(repo(), { ...CHANGE, 'docs/two\nlines.md': 'odd name\n' });
  assert.equal(r.pass, true, show(r));
  const values = runs().filter((x) => x.role === 'test');
  assert.ok(values.length);
  for (const v of values) assert.equal(v.value, null, `${v.where} run`);
  assert.equal(testStep(r).changedPaths, 'unset');
  assert.equal(testStep(r).changedPathsReason, 'newline-in-path');
});

test('REQ-GATE-99 path limits still explain an unset value when the change triggers the full suite', () => {
  const docs = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`docs/${'x'.repeat(220)}${i}.md`, 'doc']));
  for (const [files, reason] of [
    [docs, 'too-large'],
    [{ 'docs/a\nb.md': 'doc', 'package-lock.json': '{"name":"x","lockfileVersion":3,"packages":{"":{"name":"x"}}}\n' }, 'newline-in-path'],
  ]) {
    const r = gateChange(repo(), { ...CHANGE, ...files });
    assert.equal(r.pass, true, show(r));
    assert.equal(testStep(r).changedPathsReason, reason);
    assert.ok(runs().every((run) => run.value === null));
  }
});

test('REQ-GATE-100 a cached green base is reused only for a change with the same KEEL_CHANGED_PATHS', () => {
  const fx = repo();
  const cacheDir = tmp('keel-cache-');
  const baselines = () => seen(runs(), 'test', 'base').length;
  assert.equal(gateChange(fx, CHANGE, { branch: 'one', cacheDir }).pass, true);
  assert.equal(baselines(), 1, 'the first gate runs the base baseline');
  const other = { 'test/z.test.js': "import assert from 'node:assert';\nassert.ok(true);\n", 'src/b.js': 'export const b = 3;\n' };
  assert.equal(gateChange(fx, other, { branch: 'two', cacheDir }).pass, true);
  assert.equal(baselines(), 1, 'other changed paths: the baseline runs again');
  const same = { ...CHANGE, 'src/b.js': 'export const b = 4;\n' };
  assert.equal(gateChange(fx, same, { branch: 'three', cacheDir }).pass, true);
  assert.equal(baselines(), 0, 'the same changed paths as the first gate: the baseline is skipped');
});

test('REQ-GATE-108 a lint check and install never get KEEL_CHANGED_PATHS, also when keel was started with one', () => {
  process.env.KEEL_CHANGED_PATHS = 'evil';
  const over = { checks: { lint: 'node run.mjs lint', test: 'node run.mjs test' }, install: 'node run.mjs install' };
  const r = gateChange(repo(over), CHANGE);
  assert.equal(r.pass, true, show(r));
  const all = runs();
  for (const role of ['lint', 'install']) {
    const values = all.filter((x) => x.role === role);
    assert.ok(values.length, `${role} ran`);
    for (const v of values) assert.equal(v.value, null, `${role} on ${v.where}`);
  }
  for (const v of all.filter((x) => x.role === 'test')) assert.equal(v.value, EXPECTED, `test on ${v.where}: the gate's value`);
});

test('REQ-GATE-108 a full-scope test run does not pass on the KEEL_CHANGED_PATHS keel was started with', () => {
  process.env.KEEL_CHANGED_PATHS = 'evil';
  const r = gateChange(repo({ testScope: 'full' }), CHANGE);
  assert.equal(r.pass, true, show(r));
  for (const v of runs()) assert.equal(v.value, null, `${v.role} on ${v.where}`);
});

test('REQ-GATE-108 keel test runs the test command with KEEL_CHANGED_PATHS unset', () => {
  const { dir } = fixtureRepo(BASE);
  const probe = 'printf "%s\\n" "${KEEL_CHANGED_PATHS-unset}"';
  commit(dir, { 'keel.json': keelJson({ checks: { test: probe }, testCommand: probe }) }, 'chore: cfg');
  const r = spawnSync(process.execPath, [BIN, 'test', '--repo', dir], {
    encoding: 'utf8',
    env: { ...process.env, KEEL_CHANGED_PATHS: 'evil', KEEL_STATE_DIR: tmp('keel-state-'), KEEL_GATE_SLOTS: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'unset');
});
