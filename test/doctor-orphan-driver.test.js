// REQ-CLI-24: `keel doctor` names each keel test driver in a checkout of its repo whose gate is gone, by pid and
// checkout. A gate killed with SIGKILL, or a launcher from before REQ-GATE-110, leaves one running (BUI-2666, games,
// 2026-12-16: a driver with launchd as its parent kept starting test folders with no gate to read them).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { doctor, orphanDrivers } from '../src/doctor.js';
import { DRIVER_MARK } from '../src/gate.js';
import { fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

/** A pid that no process has now: one of a process that has ended. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

/** A stand-in driver, shaped as the launcher is (`node -e <script> keel-driver=<gate> …`), running in `cwd`. */
function driver(t, cwd, gate) {
  const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', `${DRIVER_MARK}=${gate}`, '/tmp/out', '/tmp/err'], {
    cwd,
    stdio: 'ignore',
  });
  t.after(() => p.kill('SIGKILL'));
  return p;
}

/** A gate-style checkout of `dir`: a linked worktree in a temp dir. */
function checkout(dir) {
  const wt = join(tmp('keel-wt-'), 'wt');
  g(dir, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
  return realpathSync(wt);
}

test('REQ-CLI-24 doctor reports the pid and checkout of a keel test driver whose gate is gone', async (t) => {
  const { dir, base } = fixtureRepo();
  const wt = checkout(dir);
  const gate = deadPid();
  const orphan = driver(t, wt, gate);
  const live = driver(t, wt, process.pid); // its gate, this process, still runs
  const other = driver(t, checkout(fixtureRepo().dir), deadPid()); // another repo's: that repo's doctor names it
  await new Promise((r) => setTimeout(r, 200)); // let the three start
  assert.deepEqual(orphanDrivers(dir), [{ pid: orphan.pid, gate, worktree: wt }]);
  assert.ok(![live.pid, other.pid].some((pid) => orphanDrivers(dir).some((d) => d.pid === pid)));
  const rows = doctor({ repo: dir, base, config: fixtureConfig({ checks: { test: 'true' }, testCommand: 'true' }) });
  const row = rows.find((r) => r.name === 'driver');
  assert.equal(row?.kind, 'advice', JSON.stringify(rows));
  assert.ok(row.output.includes(`keel test driver ${orphan.pid}`), row.output);
  assert.ok(row.output.includes(wt), row.output);
  assert.ok(row.output.includes(`gate ${gate}`), row.output);
  assert.equal(rows.filter((r) => r.name === 'driver').length, 1);
});

test('REQ-CLI-24 doctor reports no driver when every driver of the repo has its gate', async (t) => {
  const { dir } = fixtureRepo();
  driver(t, checkout(dir), process.pid);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(orphanDrivers(dir), []);
});
