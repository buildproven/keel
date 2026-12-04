import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sh } from '../src/git.js';
import { tmp } from './helpers.js';

// The command writes its process group id to `g` and its leftover child's pid to `p`; the leftover ignores SIGTERM.
const read = (dir, name) => (existsSync(join(dir, name)) ? Number(readFileSync(join(dir, name), 'utf8').trim()) : null);
const groupMembers = (pgid) =>
  spawnSync('ps', ['-A', '-o', 'pgid='], { encoding: 'utf8' })
    .stdout.split('\n')
    .filter((l) => Number(l.trim()) === pgid).length;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    throw e;
  }
};
/** Waits up to `ms` for the command's group to empty; returns the members still in it. */
function waitEmpty(pgid, ms) {
  const until = Date.now() + ms;
  let left = groupMembers(pgid);
  while (left > 0 && Date.now() < until) {
    spawnSync('sleep', ['0.1']);
    left = groupMembers(pgid);
  }
  return left;
}
/** A failing run must not leave a busy loop behind: kill the leftover by its own pid. */
const cleanup = (dir) => {
  const pid = read(dir, 'p');
  if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
};

test('REQ-GATE-82 a timed-out command has its whole process group stopped, a child that ignores SIGTERM too', () => {
  const dir = tmp();
  try {
    const r = sh(`ps -o pgid= -p $$ > g; sh -c 'echo $$ > p; trap "" TERM; while :; do :; done' & sleep 30`, dir, { timeoutSec: 1 });
    assert.equal(r.timedOut, true);
    const pgid = read(dir, 'g');
    assert.notEqual(pgid, Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim()));
    assert.equal(waitEmpty(pgid, 7000), 0, `process group ${pgid} still has members`);
    const pid = read(dir, 'p');
    assert.ok(pid && !alive(pid), `leftover ${pid} still runs`);
  } finally {
    cleanup(dir);
  }
});

test('REQ-GATE-83 a command that exits normally leaves no member of its process group running', () => {
  const dir = tmp();
  try {
    const start = Date.now();
    const r = sh(`ps -o pgid= -p $$ > g; sh -c 'echo $$ > p; trap "" TERM; sleep 30' & echo done`, dir, { timeoutSec: 10 });
    assert.deepEqual([r.timedOut, r.code, r.out], [false, 0, 'done\n']);
    assert.ok(Date.now() - start < 5000, `took ${Date.now() - start} ms`);
    const pgid = read(dir, 'g');
    assert.notEqual(pgid, Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim()));
    assert.equal(waitEmpty(pgid, 1000), 0, `process group ${pgid} still has members`);
  } finally {
    cleanup(dir);
  }
});
