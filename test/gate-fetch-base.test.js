import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { FIXTURE_TEST, commit, fixtureRepo, g, tmp } from './helpers.js';

const BIN = resolve('bin/keel.js');
const keel = (cwd, args) =>
  spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, KEEL_STATE_DIR: tmp('keel-state-'), TMPDIR: tmp('keel-tmpdir-') },
  });

const CONFIG = JSON.stringify({ checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST, review: false });

/**
 * A clone whose `origin/main` is one commit behind origin's main, as a checkout that fetched only PR refs: origin's
 * new main commit changes a workflow, and the checked-out PR branch is built on it and changes only its own file.
 */
function staleCheckout() {
  const { dir: origin } = fixtureRepo();
  commit(origin, { 'keel.json': CONFIG }, 'chore: keel config');
  const dir = realpathSync(tmp('keel-clone-'));
  g(dir, 'clone', '-q', origin, '.');
  g(dir, 'config', 'user.email', 'test@example.com');
  g(dir, 'config', 'user.name', 'test');
  g(dir, 'config', 'commit.gpgsign', 'false');
  const stale = g(dir, 'rev-parse', 'origin/main').trim();
  const fresh = commit(origin, { '.github/workflows/ci.yml': 'name: ci\n' }, 'ci: add workflow');
  g(origin, 'checkout', '-q', '-b', 'pr');
  commit(origin, { 'docs/own.md': 'own\n' }, 'chore: own file');
  g(origin, 'checkout', '-q', 'main');
  // Only the PR ref is fetched; origin/main stays at the stale commit.
  g(dir, 'fetch', '-q', 'origin', '+refs/heads/pr:refs/remotes/origin/pr');
  g(dir, 'checkout', '-q', '-b', 'pr', 'origin/pr');
  return { origin, dir, stale, fresh };
}

test("REQ-CLI-6 gate without --base fetches origin's default branch and passes locked for a branch built on its new tip", () => {
  const { dir, fresh } = staleCheckout();
  const r = keel(dir, ['gate']);
  assert.match(r.stderr, /^keel: base origin\/main$/m);
  assert.doesNotMatch(r.stderr, /verification-file-changed/);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(g(dir, 'rev-parse', 'origin/main').trim(), fresh);
});

test('REQ-CLI-6 gate without --base stops with the BaseError message when the fetch fails, never using the stale ref', () => {
  const { dir, stale } = staleCheckout();
  g(dir, 'remote', 'set-url', 'origin', realpathSync(tmp('keel-gone-')));
  const r = keel(dir, ['gate']);
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /^keel: gate stopped: cannot fetch remote origin \(.+\): .+; pass --base <ref> to use a local ref$/m);
  assert.doesNotMatch(r.stderr, /^keel: base /m);
  assert.equal(g(dir, 'rev-parse', 'origin/main').trim(), stale);
});

test('REQ-CLI-6 gate with --base uses that ref as given and does not fetch', () => {
  const { dir, stale } = staleCheckout();
  const r = keel(dir, ['gate', '--base', 'HEAD~1']);
  assert.doesNotMatch(r.stderr, /verification-file-changed/);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(g(dir, 'rev-parse', 'origin/main').trim(), stale);
});
