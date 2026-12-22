import assert from 'node:assert/strict';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { FIXED_SRC, FIXTURE_TEST, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const card = parseCard('# T-109: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const config = (command) => fixtureConfig({ checks: { test: command }, testCommand: command });
const stage = (r) => r.results.find((s) => s.name === 'test');

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

test('REQ-GATE-109 a failed head test step records the gate slots held and the CPU idle share when its first run ended', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, REGRESSION_TEST); // the regression test fails on head: add is still buggy
  const slotDir = join(tmp('keel-slots-'), 'slots');
  const r = gate({ repo: dir, base, card, config: config(FIXTURE_TEST), slotDir });
  const s = stage(r);
  assert.equal(s.pass, false, JSON.stringify(r.results, null, 2));
  assert.ok(s.load, JSON.stringify(s, null, 2));
  assert.deepEqual(Object.keys(s.load).sort(), ['gates', 'idle']);
  assert.equal(s.load.gates, 1, 'this gate holds its own slot while the test step runs');
  assert.equal(typeof s.load.idle, 'number');
  assert.ok(s.load.idle >= 0 && s.load.idle <= 1, `idle is a share: ${s.load.idle}`);
});

test('REQ-GATE-109 a head test step that passes only on the REQ-GATE-18 retry records the load of its first run', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  const mark = join(tmp('keel-flaky-'), 'ran');
  // Fails the first time on head only, then passes: flaky.
  const command = `if grep -q 'a + b' src/add.js && [ ! -e '${mark}' ]; then touch '${mark}'; exit 1; fi; ${FIXTURE_TEST}`;
  const calls = [];
  const sampleLoad = () => {
    calls.push(1);
    return { gates: 3, idle: 0.25 };
  };
  const r = gate({ repo: dir, base, card, config: config(command), sampleLoad });
  const s = stage(r);
  assert.equal(s.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(s.flaky, true);
  assert.deepEqual(s.load, { gates: 3, idle: 0.25 });
  assert.equal(calls.length, 1, 'one reading, when the first run ended');
});

test('REQ-GATE-109 a head test step that passes on its first run records no load and takes no reading', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  let calls = 0;
  const r = gate({
    repo: dir,
    base,
    card,
    config: config(FIXTURE_TEST),
    sampleLoad: () => {
      calls++;
      return { gates: 1, idle: 0.5 };
    },
  });
  const s = stage(r);
  assert.equal(s.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(s.load, undefined);
  assert.equal(calls, 0);
});

test('REQ-GATE-109 a failed check that is not the test step takes no load reading', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...FIXED_SRC, ...REGRESSION_TEST });
  let calls = 0;
  const r = gate({
    repo: dir,
    base,
    card,
    config: fixtureConfig({ checks: { lint: 'exit 1', test: FIXTURE_TEST }, testCommand: FIXTURE_TEST }),
    sampleLoad: () => {
      calls++;
      return { gates: 1, idle: 0.5 };
    },
  });
  const lint = r.results.find((x) => x.name === 'lint');
  assert.equal(lint.pass, false);
  assert.equal(lint.load, undefined);
  assert.equal(calls, 0);
});
