// REQ-GATE-110: a gate stopped by a signal leaves no process running in its checkouts. The gate waits in spawnSync,
// where Node runs no signal handler, so the detached launcher of its test command must see that its gate is gone.
// Before the fix the launcher and the slow test kept running until the test timeout (BUI-2666, games, 2026-12-16).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { shell } from '../src/gate.js';
import { FIXED_SRC, commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const BIN = resolve('bin/keel.js');

/** A test that starts a child in its own process group's reach, notes both pids and its checkout, and never ends. */
const SLOW = `
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
appendFileSync(process.argv[2], JSON.stringify({ pids: [process.pid, child.pid], cwd: process.cwd() }) + '\\n');
setInterval(() => {}, 1000);
`;

/** Pids of processes whose working directory is in `root`: from /proc on Linux, else from lsof. */
function processesIn(root) {
  const inside = (cwd) => cwd === root || cwd?.startsWith(`${root}${sep}`);
  if (process.platform === 'linux') {
    const cwdOf = (pid) => {
      try {
        return readlinkSync(`/proc/${pid}/cwd`);
      } catch (e) {
        if (['ENOENT', 'EACCES', 'ESRCH', 'EPERM'].includes(e.code)) return null; // ended, or another user's
        throw e;
      }
    };
    return readdirSync('/proc')
      .filter((n) => /^\d+$/.test(n) && inside(cwdOf(n)))
      .map(Number);
  }
  const r = spawnSync('lsof', ['-nPbw', '-d', 'cwd', '-F', 'pn'], { encoding: 'utf8' });
  const found = [];
  let pid = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && inside(line.slice(1))) found.push(pid);
  }
  return found;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    throw e;
  }
};

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'])
  test(`REQ-GATE-110 when keel gate gets ${sig} during a slow test, no process from its checkout is left 5 s later`, async (t) => {
    const marks = join(tmp('keel-marks-'), 'slow.jsonl');
    const { dir } = fixtureRepo();
    const testCommand = `node slow.cjs '${marks}'`;
    commit(
      dir,
      { 'slow.cjs': SLOW, 'keel.json': `${JSON.stringify({ checks: { test: testCommand }, testCommand, review: false })}\n` },
      'chore: cfg',
    );
    g(dir, 'branch', '-q', '-f', 'base');
    g(dir, 'checkout', '-q', '-b', 'work');
    commit(dir, FIXED_SRC, 'chore: change');
    // The gate's checkouts go in a TMPDIR of the test's own, so every process the gate started can be found by its cwd.
    const gateTmp = tmp('keel-gate-tmp-');
    const gate = spawn(process.execPath, [BIN, 'gate', '--base', 'base', '--repo', dir], {
      cwd: dir,
      env: { ...process.env, KEEL_STATE_DIR: tmp('keel-state-'), TMPDIR: gateTmp },
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true, // a group of its own: the signal below goes to the gate alone, as a caller's `kill <pid>` does
    });
    let stderr = '';
    gate.stderr.on('data', (d) => (stderr += d));
    let end = null;
    gate.on('exit', (code, signal) => (end = { code, signal }));
    const root = realpathSync(gateTmp);
    let started = [];
    t.after(() => {
      const left = new Set([...(end ? [] : [gate.pid]), ...started, ...processesIn(root)]);
      for (const pid of left) if (alive(pid)) process.kill(pid, 'SIGKILL');
    });
    for (const until = Date.now() + 20_000; !existsSync(marks) && !end && Date.now() < until;) await sleep(50);
    assert.ok(existsSync(marks), `the slow test never started:\n${stderr}`);
    const note = JSON.parse(readFileSync(marks, 'utf8').split('\n')[0]);
    started = note.pids;
    assert.ok(realpathSync(note.cwd).startsWith(`${root}${sep}`), `the test ran outside the gate's TMPDIR: ${note.cwd}`);
    process.kill(gate.pid, sig);
    await sleep(5000);
    // The gate ends by the signal, at once: a listener cannot run while it waits in spawnSync, so one would hold it there.
    assert.deepEqual(end, { code: null, signal: sig }, `the gate did not end by its ${sig}`);
    assert.deepEqual(processesIn(root), [], 'processes still run in the stopped gate checkouts');
    assert.deepEqual(started.filter(alive), [], 'the test command and its child outlived the gate');
    // REQ-RUN-47: the empty GH_CONFIG_DIR the gate gave its commands is removed although the gate could not remove it.
    assert.deepEqual(
      readdirSync(gateTmp).filter((n) => n.startsWith('keel-nogh-')),
      [],
      'the gate left its keel-nogh dir',
    );
  });

test('REQ-GATE-110 after a command, every signal listener of the process is back, a once listener still once', () => {
  const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const kept = () => {};
  const one = () => {};
  process.on('SIGHUP', kept);
  process.once('SIGHUP', one);
  const run = () => shell('echo ok', tmp('keel-sh-'), fixtureConfig({ checks: { t: 'true' }, testCommand: 'true' }));
  run(); // the first command's env adds the REQ-RUN-47 listener of SIGTERM and SIGINT, which must come back too
  const before = SIGNALS.map((s) => process.rawListeners(s));
  assert.ok(before[0].length > 0 && before[1].length > 0, 'the REQ-RUN-47 listener is in place');
  try {
    const r = run();
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(
      SIGNALS.map((s) => process.rawListeners(s)),
      before,
    );
    process.emit('SIGHUP', 'SIGHUP');
    assert.deepEqual(
      process.listeners('SIGHUP').filter((l) => l === kept || l === one),
      [kept],
      'the once listener ran once',
    );
  } finally {
    process.off('SIGHUP', kept);
    process.off('SIGHUP', one);
  }
});
