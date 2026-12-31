// REQ-GATE-123, REQ-GATE-124: a gate whose node binary was deleted under it (a Homebrew upgrade replaced `node@24` while
// three trains gated, 2026-12-31) gives no verdict on the code, and children start from the path that follows an upgrade.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate, stageLine } from '../src/gate.js';
import { nodeBin } from '../src/node-bin.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const chore = () => parseCard('# T-1: notes\nkind: chore\nsize: S\n');
const stage = (r, name) => r.results.find((s) => s.name === name);

/** A failing command that counts its runs in a file. */
function counter() {
  const file = join(tmp('keel-node-runs-'), 'runs');
  return {
    command: `echo run >> '${file}'; exit 1`,
    runs: () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0),
  };
}

function gateWith(checks, nodePath) {
  const { dir, base } = fixtureRepo();
  commit(dir, { 'notes.txt': 'x\n' });
  const config = fixtureConfig({ checks, testCommand: checks.test ?? null });
  return gate({ repo: dir, base, card: chore(), config, nodePath });
}

const gone = () => join(tmp('keel-node-gone-'), 'Cellar', 'node@24', '24.0.0', 'bin', 'node');

test('REQ-GATE-123 a failing test with the node path missing fails with rule node-replaced after one run', () => {
  const c = counter();
  const missing = gone();
  const r = gateWith({ test: c.command }, missing);
  const t = stage(r, 'test');
  assert.equal(r.pass, false);
  assert.equal(t.problems[0]?.rule, 'node-replaced', JSON.stringify(r.results));
  assert.ok(t.problems[0].detail.includes(missing), t.problems[0].detail);
  assert.match(t.problems[0].detail, /gate again/);
  assert.equal(c.runs(), 1, 'no retry');
  assert.deepEqual(
    t.problems.map((p) => p.rule),
    ['node-replaced'],
    'no test verdict: no REQ-GATE-77 class beside it',
  );
  assert.match(stageLine(t), /"rule":"node-replaced"/);
});

test('REQ-GATE-123 a failing check that is not the test with the node path missing fails with node-replaced and no retry', () => {
  const c = counter();
  const r = gateWith({ lint: c.command }, gone());
  assert.equal(stage(r, 'lint').problems[0]?.rule, 'node-replaced', JSON.stringify(r.results));
  assert.equal(c.runs(), 1);
});

test('REQ-GATE-123 with the node path present the same failure is a normal one with its retry', () => {
  const c = counter();
  const r = gateWith({ test: c.command }, process.execPath);
  const t = stage(r, 'test');
  assert.equal(r.pass, false);
  assert.notEqual(t.problems[0]?.rule, 'node-replaced');
  assert.equal(c.runs(), 2, 'the REQ-GATE-18 retry ran');
});

test('REQ-GATE-123 a passing check with the node path missing still passes', () => {
  const r = gateWith({ lint: 'true' }, gone());
  assert.equal(stage(r, 'lint').pass, true, JSON.stringify(r.results));
});

/** A fake Homebrew prefix with `Cellar/node@24/24.1.0/bin/node`, and the `opt/node@24` link when `opt` is set. */
function prefix({ opt }) {
  const root = tmp('keel-brew-');
  const cellar = join(root, 'Cellar', 'node@24', '24.1.0', 'bin');
  mkdirSync(cellar, { recursive: true });
  writeFileSync(join(cellar, 'node'), '');
  if (opt) {
    mkdirSync(join(root, 'opt', 'node@24', 'bin'), { recursive: true });
    writeFileSync(join(root, 'opt', 'node@24', 'bin', 'node'), '');
  }
  return { root, cellarNode: join(cellar, 'node'), optNode: join(root, 'opt', 'node@24', 'bin', 'node') };
}

test('REQ-GATE-124 a Cellar node path with an opt link gives the opt path', () => {
  const p = prefix({ opt: true });
  assert.equal(nodeBin(p.cellarNode), p.optNode);
});

test('REQ-GATE-124 a Cellar node path with no opt link stays unchanged', () => {
  const p = prefix({ opt: false });
  assert.equal(nodeBin(p.cellarNode), p.cellarNode);
});

test('REQ-GATE-124 a node path outside a Cellar stays unchanged', () => {
  const dir = join(tmp('keel-nvm-'), 'versions', 'node', 'v24.1.0', 'bin', 'node');
  assert.equal(nodeBin(dir), dir);
  assert.equal(nodeBin('/usr/local/bin/node'), '/usr/local/bin/node');
});

test('REQ-GATE-124 with no argument it reads process.execPath', () => {
  assert.equal(nodeBin(), nodeBin(process.execPath));
});
