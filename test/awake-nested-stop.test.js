// REQ-GATE-113: a stopped command that is itself under a nested watchdog (a gate that runs Keel's own tests) leaves nothing.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { shell } from '../src/gate.js';
import { sh } from '../src/git.js';
import { tmp, write } from './helpers.js';

const git = fileURLToPath(new URL('../src/git.js', import.meta.url));
const pidIn = (file) => (existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : null);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    throw e;
  }
};

test('REQ-GATE-113 a nested watchdog stops a child that ignores SIGTERM before the outer SIGKILL reaches it', async () => {
  const dir = tmp();
  const file = join(dir, 'p');
  // The innermost command ignores SIGTERM and ends by itself after 40 s, so a failing run leaves nothing for good.
  const inner = 'echo $$ > p; trap "" TERM; sleep 40; :';
  write(dir, {
    'nested.mjs': `import { sh } from ${JSON.stringify(git)};\nsh(${JSON.stringify(inner)}, ${JSON.stringify(dir)}, { timeoutSec: 60 });\n`,
  });
  try {
    const r = sh(`"${process.execPath}" nested.mjs; :`, dir, { timeoutSec: 4 });
    assert.equal(r.timedOut, true);
    const pid = pidIn(file);
    assert.ok(pid, 'the nested command never started');
    for (const end = Date.now() + 1500; alive(pid) && Date.now() < end;) await delay(50);
    assert.equal(alive(pid), false, `nested command ${pid} still runs`);
  } finally {
    const pid = pidIn(file);
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('REQ-GATE-113 each level gives its command a fifth of its own wait; an absent or bad value counts as 5 s', () => {
  const seen = (value) => {
    const env = { ...process.env, KEEL_NESTED_STOP_GRACE_MS: value };
    if (value === undefined) delete env.KEEL_NESTED_STOP_GRACE_MS;
    return sh('echo "$KEEL_NESTED_STOP_GRACE_MS"', tmp(), { timeoutSec: 20, env }).out.trim();
  };
  for (const value of [undefined, '', 'x', '0', '-1', '9000']) assert.equal(seen(value), '1000', String(value));
  assert.equal(seen('1000'), '200');
  assert.equal(seen('100'), '20');
  assert.equal(seen('3'), '1');
});

test('REQ-GATE-113 a gate under a watchdog stops its command before its own watchdog ends the launcher', async () => {
  const dir = tmp();
  const file = join(dir, 'p');
  const before = process.env.KEEL_NESTED_STOP_GRACE_MS;
  process.env.KEEL_NESTED_STOP_GRACE_MS = '1000';
  try {
    const r = shell('echo $$ > p; trap "" TERM; sleep 40; :', dir, { workerEnvAllow: [] }, {}, { limitSec: 2 });
    assert.equal(r.timedOut, true);
    const pid = pidIn(file);
    assert.ok(pid, 'the command never started');
    for (const end = Date.now() + 500; alive(pid) && Date.now() < end;) await delay(50);
    assert.equal(alive(pid), false, `command ${pid} still runs`);
  } finally {
    if (before === undefined) delete process.env.KEEL_NESTED_STOP_GRACE_MS;
    else process.env.KEEL_NESTED_STOP_GRACE_MS = before;
    const pid = pidIn(file);
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  }
});
