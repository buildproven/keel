import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
// Namespace import: before BUI-2750 a missing export fails only its own tests.
import * as doctors from '../src/doctor.js';
import { FIXTURE_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const BIN = resolve('bin/keel.js');
const FIX = 'sudo pmset -c sleep 0';

const pmsetOut = (acSleep, batterySleep = 5) =>
  `Battery Power:\n sleep                ${batterySleep}\n displaysleep         2\n disksleep            10\nAC Power:\n displaysleep         10\n disksleep            10\n sleep                ${acSleep}\n`;

const advise = (over = {}) => {
  assert.equal(typeof doctors.acSleepAdvice, 'function', 'doctor.js exports acSleepAdvice');
  return doctors.acSleepAdvice({
    platform: 'darwin',
    pollersHost: undefined,
    names: () => ['pollers-mac'],
    pmset: () => pmsetOut(1),
    ...over,
  });
};

/** A bin dir whose `pmset` prints `out` and logs each call to `log`. */
function pmsetStub(out) {
  const bin = tmp('keel-pmset-');
  const log = join(bin, 'calls.log');
  const file = join(bin, 'pmset');
  writeFileSync(file, `#!/bin/sh\necho "$@" >> "${log}"\ncat <<'EOF_PMSET'\n${out}EOF_PMSET\n`);
  chmodSync(file, 0o755);
  return { bin, log };
}

function repo() {
  const { dir } = fixtureRepo();
  commit(dir, { 'keel.json': JSON.stringify({ checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST }) }, 'chore: keel');
  return dir;
}

function keelDoctor(dir, bin, pollersHost) {
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, KEEL_STATE_DIR: tmp('keel-state-') };
  delete env.LINEAR_API_KEY;
  delete env.LINEAR_BUILDPROVEN_KEY;
  delete env.KEEL_POLLERS_HOST;
  if (pollersHost !== undefined) env.KEEL_POLLERS_HOST = pollersHost;
  return spawnSync(process.execPath, [BIN, 'doctor'], { cwd: dir, encoding: 'utf8', env });
}

test('REQ-CLI-26 a nonzero AC Power sleep gives one WARN that names the value and the fix, from the AC section only', () => {
  const lines = advise({ pmset: () => pmsetOut(10, 0) });
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], /\b10 minutes\b/);
  assert.ok(lines[0].includes(FIX), lines[0]);
});

test('REQ-CLI-26 an AC Power sleep of 0 says nothing, even when battery sleep is set', () => {
  assert.deepEqual(advise({ pmset: () => pmsetOut(0, 1) }), []);
});

test('REQ-CLI-26 displaysleep and disksleep lines are not the sleep value', () => {
  const out = 'AC Power:\n displaysleep         10\n disksleep            10\n';
  assert.deepEqual(advise({ pmset: () => out }), []);
});

test('REQ-CLI-26 another platform says nothing and never reads pmset', () => {
  let read = 0;
  assert.deepEqual(advise({ platform: 'linux', pmset: () => (read++, pmsetOut(1)) }), []);
  assert.equal(read, 0);
});

test('REQ-CLI-26 an unreadable pmset says nothing', () => {
  assert.deepEqual(advise({ pmset: () => null }), []);
  assert.deepEqual(advise({ pmset: () => 'not what pmset prints\n' }), []);
});

test('REQ-CLI-26 KEEL_POLLERS_HOST naming another Mac says nothing; naming this Mac, in any form, warns', () => {
  assert.deepEqual(advise({ pollersHost: 'studio.local' }), []);
  for (const host of ['pollers-mac', 'brett@Pollers-Mac.local', 'POLLERS-MAC', 'localhost']) {
    assert.equal(advise({ pollersHost: host }).length, 1, host);
  }
  assert.equal(advise({ pollersHost: '' }).length, 1, 'an empty host counts as unset');
  assert.equal(advise({ pollersHost: '  ' }).length, 1, 'a blank host counts as unset');
});

test('REQ-CLI-26 doctor() does not read the power settings, so its result does not depend on the Mac', () => {
  assert.equal(typeof doctors.acSleepAdvice, 'function', 'doctor.js exports acSleepAdvice');
  const { dir, base } = fixtureRepo();
  const { bin, log } = pmsetStub(pmsetOut(1));
  const was = process.env.PATH;
  process.env.PATH = `${bin}:${was}`;
  try {
    const rows = doctors.doctor({ repo: dir, base, config: fixtureConfig({ checks: {}, testCommand: FIXTURE_TEST }) });
    assert.ok(!rows.some((r) => r.kind === 'advice' && /pmset/.test(r.output)), JSON.stringify(rows));
  } finally {
    process.env.PATH = was;
  }
  assert.equal(existsSync(log), false, 'doctor() ran pmset');
});

const mac = { skip: process.platform !== 'darwin' && 'the command reads pmset on macOS only' };

test('REQ-CLI-26 keel doctor prints one WARN with the value and the fix and still exits 0', mac, () => {
  const { bin } = pmsetStub(pmsetOut(10));
  const r = keelDoctor(repo(), bin);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const warns = (r.stdout + r.stderr).split('\n').filter((l) => /^(keel: )?WARN this Mac sleeps on AC power/.test(l));
  assert.equal(warns.length, 1, r.stdout + r.stderr);
  assert.match(warns[0], /\b10 minutes\b/);
  assert.ok(warns[0].includes(FIX), warns[0]);
});

test('REQ-CLI-26 keel doctor says nothing when KEEL_POLLERS_HOST names another Mac or sleep is 0', mac, () => {
  const dir = repo();
  const other = keelDoctor(dir, pmsetStub(pmsetOut(10)).bin, 'some-other-mac-9f3a.example');
  assert.doesNotMatch(other.stdout + other.stderr, /sleeps on AC power/);
  const zero = keelDoctor(dir, pmsetStub(pmsetOut(0)).bin);
  assert.doesNotMatch(zero.stdout + zero.stderr, /sleeps on AC power/);
});
