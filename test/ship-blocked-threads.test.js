// REQ-SHIP-39, REQ-SHIP-40: a train PR whose checks all pass but that stays BLOCKED by an unresolved review thread
// (branch protection's conversation rule, retire-runway PR 315, 2026-12-28): `keel ship` names the thread (BUI-2892).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tmp } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEEL = join(ROOT, 'bin', 'keel.js');
const POLLS = 5;

/**
 * A repo with a bare origin, a queued branch `feat/a` with member PR #11, and fake `keel` (passes) and `gh` on PATH.
 * Every check passes and `gh pr view --json mergeStateStatus` always answers BLOCKED. `gh api graphql` answers
 * `threads` as the PR's `reviewThreads` nodes, fails (exit 1) when `threads` is null, and answers no JSON for 'not json'.
 */
function world(threads) {
  const dir = tmp('ship-threads-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const gitconfig = join(dir, 'gitconfig');
  writeFileSync(gitconfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const env = {
    ...process.env,
    HOME: dir,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    SHIP_STATE_DIR: join(dir, 'state'),
    SHIP_TMPDIR: dir,
    SHIP_POLL_MS: '0',
    SHIP_BLOCKED_POLLS: String(POLLS),
    SHIP_NET_WAIT_MS: '0',
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  mkdirSync(join(dir, 'work'));
  execFileSync('git', ['clone', '-q', remote, primary], { env });
  writeFileSync(join(primary, 'README.md'), 'base\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  g(primary, 'checkout', '-q', '-b', 'feat/a', 'origin/main');
  writeFileSync(join(primary, 'a.txt'), 'a\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'feat: a');
  g(primary, 'push', '-q', 'origin', 'feat/a');
  g(primary, 'checkout', '-q', 'main');
  const member = {
    number: 11,
    url: 'https://github.com/o/app/pull/11',
    headRefName: 'feat/a',
    base: 'main',
    title: 'feat: a',
    body: '',
    state: 'OPEN',
  };
  writeFileSync(join(dir, 'gh.json'), JSON.stringify({ prs: [member] }));
  const fake = (name, body) => {
    writeFileSync(
      join(bin, name),
      `#!/usr/bin/env node
const fs = require('fs');
const dir = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
const opt = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(dir + '/calls.log', JSON.stringify({ cmd: ${JSON.stringify(name)}, args: a }) + '\\n');
${body}
`,
    );
    chmodSync(join(bin, name), 0o755);
  };
  fake('keel', `console.log('PASS tests');`);
  fake(
    'gh',
    `const state = JSON.parse(fs.readFileSync(dir + '/gh.json', 'utf8'));
const save = () => fs.writeFileSync(dir + '/gh.json', JSON.stringify(state, null, 2));
const threads = ${JSON.stringify(threads)};
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(state.prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + state.prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  state.prs.push({ number, url, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: '', state: 'OPEN' });
  save(); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'view') { console.log('BLOCKED'); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'checks') process.exit(0);
if (a[0] === 'api' && a[1] === 'graphql') {
  if (threads === null) { console.error('GraphQL: Could not resolve to a Repository'); process.exit(1); }
  if (threads === 'not json') { console.log('<html>unicorn</html>'); process.exit(0); }
  console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } })); process.exit(0);
}
process.exit(1);`,
  );
  const ship = (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' });
  const card = join(dir, 'a.md');
  writeFileSync(card, '# a\n\nkind: feature\nsize: S\n\n## Requirements\n\n- do a\n');
  const bodyFile = join(dir, 'a.body.md');
  writeFileSync(bodyFile, '');
  assert.equal(ship('add', primary, 'feat/a', card, 'feat: a', bodyFile).status, 0);
  const calls = () =>
    readFileSync(join(dir, 'calls.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((c) => c.cmd === 'gh');
  return { primary, ship, calls, train: () => JSON.parse(readFileSync(join(dir, 'gh.json'), 'utf8')).prs.find((p) => p.number !== 11) };
}

const thread = (over) => ({
  isResolved: false,
  isOutdated: false,
  path: 'test/fixtures.test.js',
  line: 42,
  originalLine: 40,
  comments: { nodes: [{ author: { login: 'chatgpt-codex-connector' }, body: 'Fixture uses a real date.\n\nUse a fixed clock instead.' }] },
  ...over,
});
const out = (r) => `${r.stdout}${r.stderr}`;
const views = (w) => w.calls().filter((c) => c.args[0] === 'pr' && c.args[1] === 'view').length;
const graphqls = (w) => w.calls().filter((c) => c.args[0] === 'api' && c.args[1] === 'graphql').length;

test('REQ-SHIP-39 an unresolved review thread stops ship at the first BLOCKED poll and names its path, line, author and first line', () => {
  const w = world([thread({ isResolved: true, path: 'src/done.js', line: 1 }), thread({})]);
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /test\/fixtures\.test\.js:42 chatgpt-codex-connector: Fixture uses a real date\./);
  assert.doesNotMatch(out(r), /Use a fixed clock instead/, 'only the first line of the comment');
  assert.doesNotMatch(out(r), /src\/done\.js/, 'a resolved thread is not named');
  assert.doesNotMatch(out(r), /still BLOCKED after every reported check passed/);
  assert.equal(views(w), 1, 'ship stops at the first BLOCKED poll, not after the polls');
  const graphql = w.calls().filter((c) => c.args[0] === 'api' && c.args[1] === 'graphql');
  assert.equal(graphql.length, 1);
  assert.ok(
    graphql[0].args.some((x) => /reviewThreads/.test(x)),
    'it asks GitHub for reviewThreads',
  );
  assert.ok(graphql[0].args.includes('owner=o') && graphql[0].args.includes('name=app'), graphql[0].args.join(' '));
  assert.ok(graphql[0].args.includes(`number=${w.train().number}`), 'the train PR, not a member');
  assert.equal(w.train().state, 'OPEN', 'the train PR stays open');
  assert.equal(w.calls().filter((c) => c.args[1] === 'merge').length, 0);
});

test('REQ-SHIP-39 a thread with no line keeps its original line, and a deleted author is named ghost', () => {
  const w = world([thread({ line: null, originalLine: 7, comments: { nodes: [{ author: null, body: 'Nit.' }] } })]);
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /test\/fixtures\.test\.js:7 ghost: Nit\./);
});

test('REQ-SHIP-39 a null thread (one the token cannot see) is skipped and an unresolved one is still named', () => {
  const w = world([null, thread({})]);
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /BLOCKED by 1 unresolved review thread\(s\)/);
  assert.match(out(r), /test\/fixtures\.test\.js:42 chatgpt-codex-connector: Fixture uses a real date\./);
  assert.equal(views(w), 1);
});

test('REQ-SHIP-39 a resolved or outdated thread does not stop ship: it waits every poll and reports as before', () => {
  const w = world([thread({ isResolved: true }), thread({ isOutdated: true })]);
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /still BLOCKED after every reported check passed and 5 polls/);
  assert.doesNotMatch(out(r), /fixtures\.test\.js/);
  assert.equal(views(w), POLLS + 1);
  assert.equal(graphqls(w), POLLS + 1, 'the threads are read again at each BLOCKED poll: a review can land while ship waits');
});

test('REQ-SHIP-40 when gh api graphql fails, ship waits every poll and ends with the "is still BLOCKED" error', () => {
  const w = world(null);
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /still BLOCKED after every reported check passed and 5 polls; the train PR stays open/);
  assert.equal(views(w), POLLS + 1);
  assert.equal(graphqls(w), POLLS + 1, 'ship asks again at each BLOCKED poll');
  assert.equal((out(r).match(/could not read the review threads/g) ?? []).length, 1, 'the failure is shown once');
  assert.equal(w.train().state, 'OPEN');
});

for (const [why, threads] of [
  ['answers no JSON', 'not json'],
  ['names no thread', []],
  ['answers no list of threads', {}],
  ['answers only a null thread (one the token cannot see)', [null]],
]) {
  test(`REQ-SHIP-40 when gh api graphql ${why}, ship waits every poll and reports as before`, () => {
    const w = world(threads);
    const r = w.ship(w.primary);
    assert.equal(r.status, 1, out(r));
    assert.match(out(r), /still BLOCKED after every reported check passed and 5 polls/);
    assert.equal(views(w), POLLS + 1);
    assert.equal(graphqls(w), POLLS + 1);
  });
}
