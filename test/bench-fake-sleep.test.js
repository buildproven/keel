// REQ-BENCH-2: a fake client in the bench tests leaves no background sleep that holds the script's output open. The test
// waits for `close`, so one orphan sleep makes it hang until the time limit (fixed in one file, missed in its sibling).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const dir = new URL('./', import.meta.url);
const self = 'bench-fake-sleep.test.js';

/** The lines of `text` that start a sleep in the background without sending its output to /dev/null. */
const holders = (text) => text.split('\n').filter((l) => /^\s*(\/bin\/)?sleep\s.*[^&]&\s*$/.test(l) && !l.includes('>/dev/null 2>&1'));

test('REQ-BENCH-2 the check finds a background sleep that keeps the output open', () => {
  assert.equal(holders('  sleep 60 &\n  sleep "$N" &').length, 2);
  assert.equal(holders('  sleep 60 >/dev/null 2>&1 &\n  sleep 1\n  exec /bin/sleep 60 ;;').length, 0);
});

test('REQ-BENCH-2 no bench test fake leaves a background sleep that keeps the output open', () => {
  const files = readdirSync(dir).filter((f) => /^bench-.*\.test\.js$/.test(f) && f !== self);
  assert.ok(files.length > 0);
  for (const f of files) assert.deepEqual(holders(readFileSync(new URL(f, dir), 'utf8')), [], f);
});
