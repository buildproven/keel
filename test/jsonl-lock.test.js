import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendJsonl, jsonlLock, readJsonl } from '../src/ledger.js';
import { tmp } from './helpers.js';

/** Run fn with stderr captured; returns what it wrote. */
function stderrOf(fn) {
  const orig = process.stderr.write;
  let out = '';
  process.stderr.write = (s) => {
    out += s;
    return true;
  };
  try {
    fn();
  } finally {
    process.stderr.write = orig;
  }
  return out;
}

const exited = (child) => new Promise((res) => child.on('exit', res));

test('REQ-LED-22 an append waits while a shell sync holds <file>.lock, so a row is not lost in the old inode its rename replaces', async () => {
  const dir = tmp('keel-jsonl-lock-');
  const file = join(dir, 'ledger.jsonl');
  writeFileSync(file, '{"r":"old"}\n');
  writeFileSync(`${file}.sync-1`, '{"r":"old"}\n{"r":"merged"}\n');
  // The sync, as /bin/sh runs it: take the lock, rename the merge into place, release.
  execFileSync('mkdir', [jsonlLock(file)]);
  const sync = spawn('sh', ['-c', 'sleep 0.3; mv -f "$1.sync-1" "$1" && rmdir "$1.lock"', 'sh', file], { stdio: 'inherit' });
  appendJsonl(file, { r: 'appended' });
  assert.equal(await exited(sync), 0);
  assert.deepEqual(
    readJsonl(file).map((x) => x.r),
    ['old', 'merged', 'appended'],
  );
  assert.equal(existsSync(jsonlLock(file)), false);
});

test('REQ-LED-22 the append opens and writes the file only after the holder releases the lock, and leaves no lock behind', () => {
  const dir = tmp('keel-jsonl-lock-');
  const file = join(dir, 'audit.jsonl');
  writeFileSync(file, '{"r":"old"}\n');
  mkdirSync(jsonlLock(file));
  let waits = 0;
  const sleep = () => {
    waits += 1;
    if (waits < 3) return;
    // The holder renames a new file into place and only then releases the lock.
    writeFileSync(`${file}.new`, '{"r":"merged"}\n');
    renameSync(`${file}.new`, file);
    rmSync(jsonlLock(file), { recursive: true });
  };
  appendJsonl(file, { r: 'appended' }, { sleep });
  assert.equal(waits, 3);
  assert.deepEqual(
    readJsonl(file).map((x) => x.r),
    ['merged', 'appended'],
  );
  assert.equal(existsSync(jsonlLock(file)), false);
});

test('REQ-LED-22 a lock older than 30 s is a dead holder leftover: it is removed with a warning and the append does not wait', () => {
  const dir = tmp('keel-jsonl-lock-');
  const file = join(dir, 'poll-ledger.jsonl');
  const lock = jsonlLock(file);
  mkdirSync(lock);
  const old = new Date(Date.now() - 31000);
  utimesSync(lock, old, old);
  const sleep = () => assert.fail('waited on a stale lock');
  const err = stderrOf(() => appendJsonl(file, { r: 1 }, { sleep }));
  assert.match(err, /ledger\.jsonl\.lock is 3\d s old \(its holder died\); removed it/);
  assert.deepEqual(readJsonl(file), [{ r: 1 }]);
  assert.equal(existsSync(lock), false);
});

test('REQ-LED-22 when the lock is still held after 60 s, the row is appended anyway with a warning, and the holder keeps its lock', () => {
  const dir = tmp('keel-jsonl-lock-');
  const file = join(dir, 'review-spend.jsonl');
  const lock = jsonlLock(file);
  mkdirSync(lock);
  let t = 0;
  let waits = 0;
  const now = () => t;
  const sleep = () => {
    waits += 1;
    t += 1000;
  };
  const err = stderrOf(() => appendJsonl(file, { r: 1 }, { sleep, now }));
  assert.equal(waits, 60);
  assert.match(err, /review-spend\.jsonl\.lock is still held after 60 s; appended without it/);
  assert.deepEqual(readJsonl(file), [{ r: 1 }]);
  assert.equal(existsSync(lock), true, 'a lock this append did not take is not removed');
});

test('REQ-LED-22 the lock is released when the write throws, and the error is not hidden', () => {
  const dir = tmp('keel-jsonl-lock-');
  const file = join(dir, 'gate-times.jsonl');
  mkdirSync(file); // a directory where the file should be: the write fails with EISDIR
  mkdirSync(jsonlLock(file));
  let waits = 0;
  const sleep = () => {
    waits += 1;
    rmSync(jsonlLock(file), { recursive: true });
  };
  assert.throws(() => appendJsonl(file, { r: 1 }, { sleep }), { code: 'EISDIR' });
  assert.equal(waits, 1, 'the append waited for the held lock');
  assert.equal(existsSync(jsonlLock(file)), false);
});
