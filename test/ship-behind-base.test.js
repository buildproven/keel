// REQ-SHIP-46: a train PR that GitHub calls BEHIND its base (main moved while the train gated, machine-setup PR 335,
// 2026-12-31) is not a failed check: `keel ship` builds the train again on the new main (BUI-2958).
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
 * A repo with a bare origin, a queued branch `feat/a` with member PR #11, a second clone `other` with one commit for
 * main, and fake `keel` (passes) and `gh` on PATH. `trains[i]` is how the i-th train PR answers: `checks` (`pass`,
 * `pending` or `fail`) and `state` (its mergeStateStatus). The first BEHIND answer pushes `other` to main first, as a
 * merge by hand while the train gated.
 */
function world(trains) {
  const dir = tmp('ship-behind-');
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
    KEEL_STATE_DIR: join(dir, 'keel-state'),
    SHIP_STATE_DIR: join(dir, 'state'),
    SHIP_TMPDIR: dir,
    SHIP_POLL_MS: '0',
    SHIP_BLOCKED_POLLS: '3',
    SHIP_NET_WAIT_MS: '0',
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const other = join(dir, 'other');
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
  execFileSync('git', ['clone', '-q', remote, other], { env });
  writeFileSync(join(other, 'b.txt'), 'b\n');
  g(other, 'add', '-A');
  g(other, 'commit', '-q', '-m', 'feat: b (merged while the train gated)');
  const moved = g(other, 'rev-parse', 'HEAD');
  const member = { number: 11, url: 'https://github.com/o/app/pull/11', headRefName: 'feat/a', title: 'feat: a', body: '', state: 'OPEN' };
  writeFileSync(join(dir, 'gh.json'), JSON.stringify({ prs: [member], pushed: false }));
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
const trains = ${JSON.stringify(trains)};
const other = ${JSON.stringify(other)};
const byUrl = (u) => state.prs.find((p) => p.url === u || String(p.number) === u);
const answer = (u) => trains[state.prs.filter((p) => p.number !== 11).indexOf(byUrl(u))];
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(state.prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + state.prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  state.prs.push({ number, url, headRefName: opt('--head'), title: opt('--title'), body: '', state: 'OPEN' });
  save(); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'checks') {
  const c = answer(a[2]).checks;
  if (c === 'fail') { console.log('ci\\tfail\\t1m\\thttps://ci/1'); process.exit(1); }
  if (c === 'pending') { console.log('ci\\tpending\\t0\\thttps://ci/1'); process.exit(8); }
  console.log('ci\\tpass\\t1m\\thttps://ci/1'); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'view') {
  const s = answer(a[2]).state;
  if (s === 'BEHIND' && !state.pushed) {
    execFileSync('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: other });
    state.pushed = true; save();
  }
  console.log(s); process.exit(0);
}
if (a[0] === 'pr' && (a[1] === 'close' || a[1] === 'merge')) {
  byUrl(a[2]).state = a[1] === 'close' ? 'CLOSED' : 'MERGED'; save(); process.exit(0);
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
      .map((l) => JSON.parse(l));
  const gh = (sub) => calls().filter((c) => c.cmd === 'gh' && c.args[0] === 'pr' && c.args[1] === sub);
  const gates = () => calls().filter((c) => c.cmd === 'keel' && c.args[0] === 'gate');
  const trainPrs = () => JSON.parse(readFileSync(join(dir, 'gh.json'), 'utf8')).prs.filter((p) => p.number !== 11);
  const onRemote = (ref) => spawnSync('git', ['--git-dir', remote, 'rev-parse', '-q', '--verify', ref], { env, encoding: 'utf8' });
  const contains = (ref, sha) => spawnSync('git', ['--git-dir', remote, 'merge-base', '--is-ancestor', sha, ref], { env }).status === 0;
  const queuedA = () => existsSync(join(dir, 'state', 'app', 'queue', `${encodeURIComponent('feat/a')}.json`));
  const rows = () =>
    readFileSync(join(dir, 'state', 'app', 'results.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
  const failedFile = join(dir, 'state', 'app', 'failed.json');
  return { primary, ship, gh, gates, trainPrs, onRemote, contains, moved, queuedA, rows, failedFile };
}

const out = (r) => `${r.stdout}${r.stderr}`;

test('REQ-SHIP-46 a train PR BEHIND its base with CI pending is closed, built again on the new main, gated again, and the new PR merges', () => {
  const w = world([
    { checks: 'pending', state: 'BEHIND' },
    { checks: 'pass', state: 'CLEAN' },
  ]);
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.doesNotMatch(out(r), /required checks failed/);
  assert.equal(w.gates().length, 2, 'a second gate on the new head');
  const [first, second] = w.trainPrs();
  assert.ok(second, `a second train PR: ${out(r)}`);
  assert.notEqual(first.headRefName, second.headRefName, 'a new train branch, so no push is forced');
  assert.equal(first.state, 'CLOSED');
  const close = w.gh('close').find((c) => c.args[2] === first.url);
  assert.ok(close, 'the BEHIND train PR is closed');
  assert.match(close.args[close.args.indexOf('--comment') + 1], /main moved/);
  assert.notEqual(w.onRemote(`refs/heads/${first.headRefName}`).status, 0, 'the BEHIND train branch is deleted');
  assert.ok(w.contains(`refs/heads/${second.headRefName}`, w.moved), 'the new train is built on the new origin/main');
  const merges = w.gh('merge');
  assert.equal(merges.length, 1, 'only the second PR merges');
  assert.equal(merges[0].args[2], second.url);
  const gatedHead = merges[0].args[merges[0].args.indexOf('--match-head-commit') + 1];
  assert.equal(gatedHead, w.onRemote(`refs/heads/${second.headRefName}`).stdout.trim(), 'it merges the head its gate passed');
  assert.equal(second.state, 'MERGED');
  assert.equal(w.queuedA(), false, 'the member leaves the queue once merged');
  assert.deepEqual(
    w.rows().map((row) => row.outcome),
    ['closed: main moved', 'merged'],
  );
});

test('REQ-SHIP-46 a second BEHIND train stops ship, keeps the member queued, blames no branch, and says main moved twice', () => {
  const w = world([
    { checks: 'pending', state: 'BEHIND' },
    { checks: 'pending', state: 'BEHIND' },
  ]);
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /main moved twice while the train gated/);
  assert.doesNotMatch(out(r), /required checks failed/);
  assert.equal(w.gates().length, 2, 'no third gate');
  assert.equal(w.gh('merge').length, 0, 'nothing merges');
  assert.ok(w.queuedA(), 'the member stays queued');
  assert.equal(existsSync(w.failedFile), false, 'no branch is blamed');
  assert.doesNotMatch(out(r), /culprit|FAILED/);
  assert.deepEqual(
    w.trainPrs().map((p) => p.state),
    ['CLOSED', 'CLOSED'],
  );
  assert.equal(w.rows().at(-1).outcome, 'blocked');
});

test('REQ-SHIP-46 a failed check in merge state BEHIND still stops ship with required checks failed', () => {
  const w = world([{ checks: 'fail', state: 'BEHIND' }]);
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /required checks failed on \S+ \(merge state BEHIND\)/);
  assert.equal(w.gates().length, 1, 'no second gate');
  assert.equal(w.gh('close').length, 0, 'the train PR stays open');
  assert.equal(w.trainPrs()[0].state, 'OPEN');
  assert.equal(w.gh('merge').length, 0);
});
