// REQ-LINEAR-66: one flaky base run must not keep a finished card open for good.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { verifyDone } from '../src/done.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-done-flaky-');
});

/** A test command that fails its first `fails` runs, counted outside the checkout. */
const flaky = (fails) => {
  const count = join(tmp('keel-done-count-'), 'n');
  return `n=$(cat ${count} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${count}; [ $n -gt ${fails} ]`;
};
const claim = (dir) => `already satisfied: commit ${commit(dir, { 'src/post.js': 'export const post = 1;\n' }, 'feat: post')} added it.`;
const verify = (command) => {
  const { dir } = fixtureRepo();
  const reason = claim(dir);
  return verifyDone({ repo: dir, base: 'HEAD', config: fixtureConfig({ checks: { test: command }, testCommand: command }), reason });
};

test('REQ-LINEAR-66 a base check that fails once and passes on the rerun holds the evidence, and says so', () => {
  const r = verify(flaky(1));
  assert.equal(r.ok, true, r.why);
  assert.ok(
    r.evidence.some((e) => /test failed once on base and passed on the rerun/.test(e)),
    r.evidence.join('; '),
  );
});

test('REQ-LINEAR-66 a base check that fails twice keeps the issue open', () => {
  const r = verify(flaky(2));
  assert.equal(r.ok, false);
  assert.match(r.why, /check test failed on base [0-9a-f]{12}, twice/);
});
