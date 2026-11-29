import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { dirname, join } from 'node:path';
import { commit, fixtureRepo, tmp } from './helpers.js';

const keel = (...args) => spawnSync(process.execPath, ['bin/keel.js', ...args], { encoding: 'utf8' });

test('REQ-CLI-1 --help, -h, and no command print usage to stdout and exit 0', () => {
  for (const args of [['--help'], ['-h'], []]) {
    const r = keel(...args);
    assert.equal(r.status, 0, `keel ${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stdout, /keel gate \[--base <ref>\] \[--card <card.md>\]/);
    assert.equal(r.stderr, '');
  }
});

test('REQ-CLI-2 an unknown option prints one keel: line and usage, exits 2, no stack trace', () => {
  const r = keel('gate', '--bogus');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^keel: .*--bogus/m);
  assert.match(r.stderr, /keel gate \[--base/);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
});

test('REQ-CLI-2 an unknown command exits 2 with usage on stderr', () => {
  const r = keel('frobnicate');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^keel: unknown command "frobnicate"/m);
  assert.equal(r.stdout, '');
});

test('REQ-CLI-2 a missing required argument exits 2 without a stack trace', () => {
  // poll reads keel.json from the repo it runs in, so give it a fixture with no linearProject
  // instead of whatever repo the tests happen to run from.
  const { dir } = fixtureRepo();
  commit(dir, { 'keel.json': JSON.stringify({ checks: { test: 'true' }, testCommand: 'true' }) }, 'cfg');
  for (const args of [['gate', '--repo', dir], ['run'], ['poll', '--repo', dir]]) {
    const r = keel(...args);
    assert.equal(r.status, 2, `keel ${args.join(' ')}`);
    assert.match(r.stderr, /^keel: /m);
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  }
});

test('REQ-CLI-18 keel doctor outside a git repo exits 2 and names the fix', () => {
  const dir = tmp();
  // Stop git at the temp dir, so a repo above it (a tmpdir inside a checkout) cannot make it a work tree.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(dir) };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const bin = join(process.cwd(), 'bin/keel.js');
  const commands = [['doctor'], ['test'], ['audit'], ['gate'], ['poll'], ['run', 'card.md'], ['run', 'BUI-1']];
  // check-card with an issue ID reads keel.json for the issue's project, with or without --base.
  for (const args of [...commands, ['check-card', 'BUI-1'], ['check-card', 'BUI-1', '--base', 'HEAD']]) {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.status, 2, `keel ${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, new RegExp(`^keel: ${args[0]} needs a git repository \\(run it inside a repo\\)$`, 'm'));
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  }
  // --repo names the directory that must be a repo, wherever keel runs from.
  const r = spawnSync(process.execPath, ['bin/keel.js', 'doctor', '--repo', dir], { env, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^keel: doctor needs a git repository \(run it inside a repo\)$/m);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
});
