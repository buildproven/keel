// REQ-SHIP-33, REQ-SHIP-34, REQ-SHIP-36: a train PR GitHub merged (auto-merge) or closed while `keel ship` waits for its
// checks (BUI-2786), or in the moment before ship's own merge.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tmp } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEEL = join(ROOT, 'bin', 'keel.js');

/**
 * A repo with a bare origin, a queued branch `feat/a` with member PR #11, and fake `keel` (passes) and `gh` on PATH.
 * `gh pr view --json mergeStateStatus` answers `mergeState`; `gh pr merge` always fails, as for a PR that is not open; `gh pr view --json state,headRefOid` answers `prState` at the
 * gated head (`head: 'gated'`) or another one, and a MERGED answer at the gated head puts that head on main first, as
 * GitHub's auto-merge did.
 */
function world({ prState, head, mergeState = 'UNKNOWN' }) {
  const dir = tmp('ship-merged-');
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
    SHIP_BLOCKED_POLLS: '3',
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
const { execFileSync } = require('child_process');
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
const find = (ref) => state.prs.find((p) => String(p.number) === String(ref).split('/').pop());
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(state.prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + state.prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  state.prs.push({ number, url, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: '', state: 'OPEN' });
  save(); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'view' && opt('--json') === 'mergeStateStatus') { console.log(${JSON.stringify(mergeState)}); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'view') {
  const pr = find(a[2]);
  const gated = execFileSync('git', ['rev-parse', 'refs/remotes/origin/' + pr.headRefName], { encoding: 'utf8' }).trim();
  const headRefOid = ${JSON.stringify(head)} === 'gated' ? gated : '0123456789abcdef0123456789abcdef01234567';
  if (${JSON.stringify(prState)} === 'MERGED' && headRefOid === gated) execFileSync('git', ['push', '-q', 'origin', gated + ':refs/heads/' + pr.base]);
  pr.state = ${JSON.stringify(prState)}; save();
  console.log(JSON.stringify({ state: pr.state, headRefOid })); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'checks') process.exit(0);
if (a[0] === 'pr' && a[1] === 'merge') { console.error('GraphQL: Pull Request is not mergeable (mergePullRequest)'); process.exit(1); }
if (a[0] === 'pr' && a[1] === 'close') { const pr = find(a[2]); pr.state = 'CLOSED'; save(); process.exit(0); }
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
  const results = () => {
    const f = join(dir, 'state', 'app', 'results.jsonl');
    return existsSync(f)
      ? readFileSync(f, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : [];
  };
  const gh = () => JSON.parse(readFileSync(join(dir, 'gh.json'), 'utf8'));
  return { primary, g, ship, calls, results, gh };
}

const out = (r) => `${r.stdout}${r.stderr}`;
const merges = (w) => w.calls().filter((c) => c.args[0] === 'pr' && c.args[1] === 'merge').length;
const mergeStateViews = (w) => w.calls().filter((c) => c.args[1] === 'view' && c.args.includes('mergeStateStatus')).length;

test('REQ-SHIP-33 a train PR GitHub merged at the gated head while ship waits finishes the train without gh pr merge', () => {
  const w = world({ prState: 'MERGED', head: 'gated' });
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  const train = w.gh().prs.find((p) => p.headRefName.startsWith('train/'));
  const gated = w.g(w.primary, 'rev-parse', `refs/remotes/origin/${train.headRefName}`);
  assert.match(r.stdout, new RegExp(`^ship: ${train.url} was already merged at ${gated}$`, 'm'));
  assert.equal(merges(w), 0, 'no gh pr merge call');
  assert.equal(w.gh().prs.find((p) => p.number === 11).state, 'CLOSED', 'the member PR is closed');
  assert.match(w.ship('status', w.primary).stdout, /^ {2}queue: empty$/m, 'the member left the queue');
  const last = w.results().at(-1);
  assert.equal(last.outcome, 'merged');
  assert.equal(last.pr, train.url);
  assert.equal(last.sha, gated);
  assert.equal(readFileSync(join(w.primary, 'a.txt'), 'utf8'), 'a\n', 'the primary checkout was fast-forwarded');
});

for (const [prState, head] of [
  ['CLOSED', 'gated'],
  ['MERGED', 'other'],
]) {
  test(`REQ-SHIP-34 a train PR that is ${prState} at the ${head} head while ship waits fails at once and keeps the member queued`, () => {
    const w = world({ prState, head });
    const r = w.ship(w.primary);
    assert.equal(r.status, 1, out(r));
    const train = w.gh().prs.find((p) => p.headRefName.startsWith('train/'));
    const shown =
      head === 'gated'
        ? w.g(w.primary, 'rev-parse', `refs/remotes/origin/${train.headRefName}`)
        : '0123456789abcdef0123456789abcdef01234567';
    assert.match(out(r), new RegExp(`${train.url} is ${prState} at ${shown}`));
    assert.doesNotMatch(out(r), /polls/);
    assert.equal(mergeStateViews(w), 1, 'ship stops at the first answer, not after SHIP_BLOCKED_POLLS');
    assert.equal(merges(w), 0, 'no gh pr merge call');
    assert.match(w.ship('status', w.primary).stdout, /^ {2}queue: feat\/a$/m, 'the member stays queued');
    assert.equal(w.gh().prs.find((p) => p.number === 11).state, 'OPEN', 'the member PR stays open');
    assert.equal(w.results().at(-1).outcome, 'not merged');
  });
}

test('REQ-SHIP-36 a train PR GitHub merged at the gated head just before gh pr merge finishes the train', () => {
  const w = world({ prState: 'MERGED', head: 'gated', mergeState: 'CLEAN' });
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.equal(merges(w), 1, 'ship tried its own merge once');
  assert.match(r.stdout, /^ship: https:\/\/github\.com\/o\/app\/pull\/\d+ was already merged at [0-9a-f]{40}$/m);
  assert.equal(w.gh().prs.find((p) => p.number === 11).state, 'CLOSED', 'the member PR is closed');
  assert.match(w.ship('status', w.primary).stdout, /^ {2}queue: empty$/m, 'the member left the queue');
  assert.equal(w.results().at(-1).outcome, 'merged');
});

for (const [prState, head] of [
  ['OPEN', 'gated'],
  ['CLOSED', 'gated'],
  ['MERGED', 'other'],
]) {
  test(`REQ-SHIP-36 a failed gh pr merge still fails the train when the PR is ${prState} at the ${head} head`, () => {
    const w = world({ prState, head, mergeState: 'CLEAN' });
    const r = w.ship(w.primary);
    assert.equal(r.status, 1, out(r));
    assert.match(out(r), /gh pr merge .* failed \(exit 1\):\nGraphQL: Pull Request is not mergeable/);
    assert.match(w.ship('status', w.primary).stdout, /^ {2}queue: feat\/a$/m, 'the member stays queued');
    assert.equal(w.results().at(-1).outcome, 'not merged');
  });
}
