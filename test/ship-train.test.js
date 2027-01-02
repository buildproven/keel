// REQ-SHIP-1..25: keel ship, the merge train moved from machine-setup's scripts/ship.mjs (BUI-2602). The tests below are
// machine-setup's test/ship*.test.js, run against `keel ship` instead of the old script, and its test/held-out.test.js.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { builtCardFile } from '../src/run.js';
import { mergeHeldOut } from '../src/ship.js';
import { tmp } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEEL = join(ROOT, 'bin', 'keel.js');

// ---- from machine-setup test/ship.test.js ----

/**
 * A repo with a bare origin, real git, and fake `gh` and `keel` on PATH. The fake keel passes unless the gated checkout
 * has a BREAK file (then `FAIL tests`); the fake gh keeps PRs in gh.json and "merges" by pushing the head to main.
 */
function world(name = 'app') {
  const dir = tmp('ship-');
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
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', name);
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  mkdirSync(join(dir, 'work'));
  execFileSync('git', ['clone', '-q', remote, primary], { env });
  writeFileSync(join(primary, 'README.md'), 'base\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  writeFileSync(join(dir, 'gh.json'), JSON.stringify({ prs: [], checksFail: false }));
  const fake = (name, body) => {
    writeFileSync(
      join(bin, name),
      `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const dir = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
const opt = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(dir + '/calls.log', JSON.stringify({ cmd: ${JSON.stringify(name)}, args: a, cwd: process.cwd() }) + '\\n');
${body}
`,
    );
    chmodSync(join(bin, name), 0o755);
  };
  fake(
    'keel',
    `const repo = opt('--repo');
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
const card = fs.readFileSync(opt('--card'), 'utf8');
const held = /^heldOut: (.+)$/m.exec(card)?.[1];
const heldFiles = held ? fs.readdirSync(held, { recursive: true }).sort() : [];
const files = execFileSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8' }).trim().split('\\n');
fs.appendFileSync(dir + '/gates.log', JSON.stringify({ head, card, heldFiles, files, status: a.includes('--status') }) + '\\n');
if (fs.readdirSync(repo).includes('BREAK-KEEL')) { console.log('keel: PASS checks'); console.log('keel: FAIL test [{"rule":"test-failed"}]'); process.exit(1); }
if (fs.readdirSync(repo).some((f) => f.startsWith('BREAK'))) { console.log('PASS checks'); console.log('FAIL tests [{"rule":"test-failed"}]'); process.exit(1); }
console.log('PASS tests');`,
  );
  fake(
    'gh',
    `const state = JSON.parse(fs.readFileSync(dir + '/gh.json', 'utf8'));
const save = () => fs.writeFileSync(dir + '/gh.json', JSON.stringify(state, null, 2));
const find = (ref) => state.prs.find((p) => String(p.number) === String(ref).split('/').pop());
if (a[0] === 'pr' && a[1] === 'list' && state.createFailed && state.listFails > 0) { state.listFails--; save(); console.error('GraphQL: Something went wrong'); process.exit(1); }
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(state.prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create' && state.createFails > 0) {
  state.createFails--;
  state.createFailed = true;
  if (state.createFailsAfterCreate) { const number = 100 + state.prs.length; state.prs.push({ number, url: 'https://github.com/o/app/pull/' + number, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: '', state: 'OPEN' }); }
  save(); console.error('GraphQL: Something went wrong while executing your query'); process.exit(1);
}
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + state.prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  state.prs.push({ number, url, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: fs.readFileSync(opt('--body-file'), 'utf8'), state: 'OPEN' });
  save(); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'view') { state.views = (state.views ?? 0) + 1; const m = (state.mergeStates ?? []).shift() ?? (state.checksFail ? 'BLOCKED' : 'CLEAN'); save(); console.log(m); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'checks' && state.checksPending) { console.log('ci\\tpending'); process.exit(8); }
if (a[0] === 'pr' && a[1] === 'checks' && (state.failFor ?? []).includes(a[2])) { console.log('ci\\tfail'); process.exit(1); }
if (a[0] === 'pr' && a[1] === 'checks') { if (state.noChecks > 0) { state.noChecks--; save(); console.log('no checks reported on the branch'); process.exit(1); } if (state.checksFail) { console.log('ci\\tfail'); process.exit(1); } process.exit(0); }
if (a[0] === 'pr' && a[1] === 'merge') {
  const pr = find(a[2]);
  let head = opt('--match-head-commit');
  if (state.squash) {
    // GitHub's squash merge: one new commit with the head's tree on the base, so the members are not its ancestors.
    execFileSync('git', ['fetch', '-q', 'origin', pr.base], { cwd: process.cwd() });
    head = execFileSync('git', ['commit-tree', head + '^{tree}', '-p', 'FETCH_HEAD', '-m', pr.title], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  }
  execFileSync('git', ['push', '-q', 'origin', head + ':refs/heads/' + pr.base], { cwd: process.cwd() });
  pr.state = 'MERGED';
  for (const n of state.mergeWith ?? []) find(n).state = 'MERGED'; // GitHub auto-merged a member PR on its own meanwhile
  save(); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'close' && find(a[2]).state === 'MERGED') { console.error('X Pull request o/app#' + a[2] + " can't be closed because it was already merged"); process.exit(1); }
if (a[0] === 'pr' && a[1] === 'close') { const pr = find(a[2]); pr.state = 'CLOSED'; pr.comment = opt('--comment'); save(); process.exit(0); }
process.exit(1);`,
  );
  const ghState = () => JSON.parse(readFileSync(join(dir, 'gh.json'), 'utf8'));
  return {
    dir,
    env,
    primary,
    g,
    ship: (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' }),
    /** A branch off main with one commit adding `files`; pushed, and with an open PR when `pr` is given. */
    branch(name, files, { msg = `feat: ${name}`, pr = null } = {}) {
      g(primary, 'checkout', '-q', '-b', name, 'origin/main');
      for (const [p, c] of Object.entries(files)) {
        mkdirSync(join(primary, p, '..'), { recursive: true });
        writeFileSync(join(primary, p), c);
      }
      g(primary, 'add', '-A');
      g(primary, 'commit', '-q', '-m', msg);
      g(primary, 'push', '-q', 'origin', name);
      g(primary, 'checkout', '-q', 'main');
      if (pr) {
        const state = ghState();
        state.prs.push({
          number: pr.number,
          url: `https://github.com/o/app/pull/${pr.number}`,
          headRefName: name,
          base: 'main',
          title: pr.title,
          body: pr.body,
          state: 'OPEN',
        });
        writeFileSync(join(dir, 'gh.json'), JSON.stringify(state));
      }
    },
    card(name, header) {
      const file = join(dir, `${name}.md`);
      writeFileSync(file, `# ${name}\n\n${header}\n\n## Requirements\n\n- do ${name}\n`);
      return file;
    },
    body(name, text) {
      const file = join(dir, `${name}.body.md`);
      writeFileSync(file, text);
      return file;
    },
    gh: ghState,
    setMergeStates(states) {
      const s = ghState();
      s.mergeStates = states;
      writeFileSync(join(dir, 'gh.json'), JSON.stringify(s));
    },
    setGh(fields) {
      writeFileSync(join(dir, 'gh.json'), JSON.stringify({ ...ghState(), ...fields }));
    },
    setChecksFail(v) {
      const s = ghState();
      s.checksFail = v;
      writeFileSync(join(dir, 'gh.json'), JSON.stringify(s));
    },
    setChecksFailFor(url) {
      const s = ghState();
      s.failFor = [...(s.failFor ?? []), url];
      writeFileSync(join(dir, 'gh.json'), JSON.stringify(s));
    },
    setChecksPending(v) {
      const s = ghState();
      s.checksPending = v;
      writeFileSync(join(dir, 'gh.json'), JSON.stringify(s));
    },
    gates: () =>
      existsSync(join(dir, 'gates.log'))
        ? readFileSync(join(dir, 'gates.log'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [],
    calls: (cmd) =>
      readFileSync(join(dir, 'calls.log'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((c) => c.cmd === cmd),
    stateDir: join(dir, 'state', name),
  };
}

const out = (r) => r.stdout + r.stderr;

test('REQ-SHIP-1 add queues a branch with its card and body; a run takes queued branches, then local branches with open PRs', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' });
  w.branch('feat/b', { 'b.txt': 'b\n' }, { pr: { number: 7, title: 'feat: b', body: 'Closes BUI-2' } });
  w.branch('feat/c', { 'c.txt': 'c\n' }); // no PR and not queued: not shipped
  const bad = w.card('bad', 'kind: nonsense\nsize: S');
  assert.notEqual(w.ship('add', w.primary, 'feat/a', bad, 'feat: a', w.body('a', 'x')).status, 0, 'an invalid card is refused');
  const r = w.ship('add', w.primary, 'feat/a', w.card('a', 'kind: feature\nsize: S\npaths: a.txt'), 'feat: a', w.body('a', 'Closes BUI-1'));
  assert.equal(r.status, 0, out(r));
  assert.ok(existsSync(join(w.stateDir, 'queue', `${encodeURIComponent('feat/a')}.json`)));
  const s = w.ship(w.primary);
  assert.equal(s.status, 0, out(s));
  const [gate] = w.gates();
  assert.ok(gate.files.includes('a.txt') && gate.files.includes('b.txt'), 'queued and open-PR branches are in the train');
  assert.ok(!gate.files.includes('c.txt'), 'a branch with no PR and no queue entry is not');
  assert.match(gate.card, /- feat\/a\n- feat\/b/, 'queued first, then PR branches');
  assert.deepEqual(readdirSync(join(w.stateDir, 'queue')), [], 'merged branches leave the queue');
});

test('REQ-SHIP-41 ship reads testScope from the base keel.json: a "runner" train does not ask for the full suite', () => {
  const gateCard = (config) => {
    const w = world();
    if (config) {
      writeFileSync(join(w.primary, 'keel.json'), JSON.stringify(config));
      w.g(w.primary, 'add', '-A');
      w.g(w.primary, 'commit', '-q', '-m', 'chore: config');
      w.g(w.primary, 'push', '-q', 'origin', 'HEAD:main');
    }
    w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 1, title: 'feat: a', body: '' } });
    w.branch('feat/b', { 'b.txt': 'b\n' }, { pr: { number: 2, title: 'feat: b', body: '' } });
    const r = w.ship(w.primary);
    assert.equal(r.status, 0, out(r));
    assert.match(w.gates()[0].card, /- feat\/a\n- feat\/b/);
    return w.gates()[0].card;
  };
  assert.doesNotMatch(gateCard({ testScope: 'runner' }), /^testScope:/m);
  assert.match(gateCard(null), /^testScope: full$/m);
});

test('REQ-SHIP-2 a live lock makes ship exit 3; a lock whose pid is gone is taken over', async () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  const lock = join(w.stateDir, 'lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'pid'), String(process.pid));
  const busy = w.ship(w.primary);
  assert.equal(busy.status, 3, out(busy));
  assert.match(out(busy), new RegExp(`busy: ship pid ${process.pid}`));
  assert.equal(w.gates().length, 0);
  const dead = spawn(process.execPath, ['-e', '']);
  const deadPid = dead.pid;
  await new Promise((done) => dead.on('exit', done));
  writeFileSync(join(lock, 'pid'), String(deadPid));
  const taken = w.ship(w.primary);
  assert.equal(taken.status, 0, out(taken));
  assert.match(out(taken), /stale lock/);
  assert.ok(!existsSync(lock), 'ship releases its lock');
});

test('REQ-SHIP-2 two repos ship at the same time under separate locks', () => {
  const a = world();
  const b = world('other');
  const shared = join(a.dir, 'state');
  b.env.SHIP_STATE_DIR = shared;
  mkdirSync(join(shared, 'app', 'lock'), { recursive: true });
  writeFileSync(join(shared, 'app', 'lock', 'pid'), String(process.pid)); // app is mid-train
  b.branch('feat/x', { 'x.txt': 'x\n' }, { pr: { number: 3, title: 'feat: x', body: '' } });
  const r = spawnSync(process.execPath, [KEEL, 'ship', b.primary], { env: b.env, encoding: 'utf8' });
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /MERGED feat\/x/);
});

test('REQ-SHIP-3 a branch that conflicts with the train is skipped and its files named; the rest merge', () => {
  const w = world();
  w.branch('feat/a', { 'README.md': 'from a\n', 'a.txt': 'a\n' }, { pr: { number: 1, title: 'feat: a', body: 'Closes BUI-1' } });
  w.branch('feat/b', { 'README.md': 'from b\n' }, { pr: { number: 2, title: 'feat: b', body: 'Closes BUI-2' } });
  w.branch('feat/c', { 'c.txt': 'c\n' }, { pr: { number: 3, title: 'feat: c', body: 'Closes BUI-3' } });
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, 'a skipped branch is reported with exit 1');
  assert.match(out(r), /skip feat\/b: conflicts with the train in README\.md/);
  assert.match(out(r), /MERGED feat\/a, feat\/c/);
  assert.equal(w.gates().length, 1);
  assert.equal(w.gh().prs.find((p) => p.number === 2).state, 'OPEN', 'the conflicting PR stays open');
});

test('REQ-SHIP-4 one keel gate --status per train, on the pushed tip, with the combined card and merged held-out tests', () => {
  const w = world();
  const h1 = join(w.dir, 'held1');
  const h2 = join(w.dir, 'held2');
  mkdirSync(join(h1, 'test'), { recursive: true });
  mkdirSync(join(h2, 'test'), { recursive: true });
  writeFileSync(join(h1, 'test', 'one.test.js'), '');
  writeFileSync(join(h2, 'test', 'two.test.js'), '');
  w.branch('feat/a', { 'src/a.js': 'a\n' });
  w.branch('fix/b', { 'src/b.js': 'b\n' }, { msg: 'fix: b' });
  w.branch('chore/c', { 'docs/c.md': 'c\n' }, { msg: 'chore: c', pr: { number: 9, title: 'chore: c', body: '' } });
  w.ship('add', w.primary, 'feat/a', w.card('a', `kind: feature\nsize: M\npaths: src/a.js\nheldOut: ${h1}`), 'feat: a', w.body('a', ''));
  w.ship(
    'add',
    w.primary,
    'fix/b',
    w.card('b', `kind: bug\nsize: S\npaths: src/b.js\nallowEdits: test/old.test.js\nheldOut: ${h2}`),
    'fix: b',
    w.body('b', ''),
  );
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  const gates = w.gates();
  assert.equal(gates.length, 1, 'one gate for three branches');
  const [gate] = gates;
  assert.ok(gate.status, 'the gate posts keel/gate on the train head');
  assert.match(gate.card, /^kind: feature$/m);
  assert.match(gate.card, /^size: M$/m);
  assert.doesNotMatch(gate.card, /^paths:/m, 'chore/c has no card, so the train is unscoped');
  assert.match(gate.card, /^allowEdits: test\/old\.test\.js$/m);
  assert.deepEqual(gate.heldFiles, ['test', join('test', 'one.test.js'), join('test', 'two.test.js')]);
  const date = new Date().toISOString().slice(0, 10);
  assert.equal(w.g(w.dir, '--git-dir', join(w.dir, 'remote.git'), 'rev-parse', 'main'), gate.head, 'the merged head is the gated head');
  const push = w.calls('gh').find((c) => c.args[1] === 'create');
  assert.equal(push.args[push.args.indexOf('--head') + 1], `train/${date}-1`);

  const scoped = world();
  scoped.branch('feat/a', { 'a.js': '' });
  scoped.branch('feat/b', { 'b.js': '' });
  scoped.ship(
    'add',
    scoped.primary,
    'feat/a',
    scoped.card('a', 'kind: refactor\nsize: S\npaths: a.js'),
    'refactor: a',
    scoped.body('a', ''),
  );
  scoped.ship(
    'add',
    scoped.primary,
    'feat/b',
    scoped.card('b', 'kind: chore\nsize: L\npaths: b.js, docs/**'),
    'chore: b',
    scoped.body('b', ''),
  );
  assert.equal(scoped.ship(scoped.primary).status, 0);
  const [card] = scoped.gates();
  assert.match(card.card, /^kind: refactor$/m);
  assert.match(card.card, /^size: L$/m);
  assert.match(card.card, /^paths: a\.js, b\.js, docs\/\*\*$/m);

  const sized = world();
  sized.branch('feat/a', { 'a.js': '' });
  sized.branch('chore/b', { 'b.js': '' });
  sized.ship('add', sized.primary, 'feat/a', sized.card('a', 'kind: feature\nsize: S'), 'feat: a', sized.body('a', ''));
  sized.ship('add', sized.primary, 'chore/b', sized.card('b', 'kind: chore\nsize: M'), 'chore: b', sized.body('b', ''));
  assert.equal(sized.ship(sized.primary).status, 0);
  const [s1] = sized.gates();
  assert.match(s1.card, /^kind: feature$/m);
  assert.match(s1.card, /^size: S$/m, 'no member owes held-out tests, so the train does not either');
});

test('REQ-SHIP-22 a member PR GitHub already merged does not fail a merged train', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: 'Closes BUI-11' } });
  w.branch('fix/b', { 'b.txt': 'b\n' }, { msg: 'fix: b', pr: { number: 12, title: 'fix: b', body: 'Refs BUI-12' } });
  w.setGh({ mergeWith: [11] });
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /#11 was already merged; nothing to close/);
  assert.equal(w.gh().prs.find((p) => p.number === 11).state, 'MERGED');
  assert.equal(w.gh().prs.find((p) => p.number === 12).state, 'CLOSED');
  assert.equal(readFileSync(join(w.primary, 'b.txt'), 'utf8'), 'b\n', 'the members after it are still closed and main fast-forwarded');
  const status = w.ship('status', w.primary);
  assert.match(out(status), / merged https:/);
  assert.doesNotMatch(out(status), /not merged/);
});

test('REQ-SHIP-5 a passing train opens one PR with every body, merges the gated head, closes member PRs, and fast-forwards main', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: 'Adds a.\n\nCloses BUI-11' } });
  w.branch('fix/b', { 'b.txt': 'b\n' }, { msg: 'fix: b', pr: { number: 12, title: 'fix: b', body: 'Fixes b.\n\nRefs BUI-12' } });
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  const train = w.gh().prs.find((p) => p.headRefName.startsWith('train/'));
  assert.equal(train.title, `feat: merge train ${train.headRefName.slice(6)} (2 PRs)`);
  assert.match(train.body, /Closes BUI-11/);
  assert.match(train.body, /Refs BUI-12/);
  assert.match(train.body, /`feat\/a` \(#11\)/);
  assert.equal(train.state, 'MERGED');
  const merge = w.calls('gh').find((c) => c.args[1] === 'merge');
  assert.deepEqual(merge.args.slice(3), ['--squash', '--match-head-commit', w.gates()[0].head]);
  assert.ok(!merge.args.includes('--admin'));
  for (const n of [11, 12]) {
    const pr = w.gh().prs.find((p) => p.number === n);
    assert.equal(pr.state, 'CLOSED');
    assert.match(pr.comment, new RegExp(train.url));
  }
  assert.equal(readFileSync(join(w.primary, 'a.txt'), 'utf8'), 'a\n', 'the primary checkout was fast-forwarded');
  assert.equal(w.g(w.primary, 'worktree', 'list').split('\n').length, 1, 'no train worktree is left behind');
  const again = w.ship(w.primary);
  assert.equal(again.status, 0, out(again));
  assert.match(out(again), /nothing to ship/);
  assert.equal(w.gates().length, 1, 'a re-run gates nothing');

  const red = world();
  red.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  red.setChecksFail(true);
  const failed = red.ship(red.primary);
  assert.equal(failed.status, 1);
  assert.match(out(failed), /required checks failed/);
  assert.equal(red.gh().prs.find((p) => p.headRefName.startsWith('train/')).state, 'OPEN');
  assert.equal(red.calls('gh').filter((c) => c.args[1] === 'merge').length, 0);
  // A re-run closes the red train first (REQ-SHIP-10); its checks still fail, so the new train fails too.
  const rerun = red.ship(red.primary);
  assert.equal(rerun.status, 1);
  assert.match(out(rerun), /closed red train PR \S+: checks failed/);
  assert.equal(red.gates().length, 2, 'the re-run gates one new train after closing the red one');
  assert.equal(red.calls('gh').filter((c) => c.args[1] === 'merge').length, 0);
});

test('REQ-SHIP-10 an open train PR whose checks failed is closed with a comment and the next train ships', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  w.setChecksFail(true);
  assert.equal(w.ship(w.primary).status, 1);
  const red = w.gh().prs.find((p) => p.headRefName.startsWith('train/'));
  assert.equal(red.state, 'OPEN');
  // A fix lands on another branch; CI is green again. The red train must not block it.
  w.branch('feat/b', { 'b.txt': 'b\n' });
  w.setChecksFail(false);
  w.setChecksFailFor(red.url);
  const next = w.ship(w.primary, 'feat/b');
  assert.equal(next.status, 0, out(next));
  const closed = w.gh().prs.find((p) => p.number === red.number);
  assert.equal(closed.state, 'CLOSED');
  assert.match(closed.comment, /checks failed/);
  assert.match(out(next), new RegExp(`closed red train PR ${red.url}`));
  assert.ok(!w.g(w.primary, 'ls-remote', 'origin', red.headRefName), 'the red train branch is deleted');
  const results = readFileSync(join(w.dir, 'state', 'app', 'results.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.ok(results.some((r) => r.outcome === 'closed: checks failed' && r.pr === red.url));
  assert.equal(w.gh().prs.find((p) => p.headRefName.startsWith('train/') && p.number !== red.number).state, 'MERGED');
  assert.equal(w.gh().prs.find((p) => p.number === 1).state, 'OPEN', 'the red train member keeps its PR to ship again');
});

test('REQ-SHIP-10 an open train PR whose checks are still running blocks a new train', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  w.setChecksFail(true);
  assert.equal(w.ship(w.primary).status, 1);
  w.setChecksFail(false);
  w.setChecksPending(true);
  const rerun = w.ship(w.primary);
  assert.equal(rerun.status, 1);
  assert.match(out(rerun), /train PR \S+ is still open/);
  assert.equal(w.gh().prs.find((p) => p.headRefName.startsWith('train/')).state, 'OPEN');
  assert.equal(w.gates().length, 1, 'no second train over an open one whose checks still run');
});

test('REQ-SHIP-6 a failing train is bisected by halves, the culprit dropped with its stage, and the rest shipped', () => {
  const w = world();
  for (const [i, b] of ['a', 'b', 'c', 'd'].entries())
    w.branch(`feat/${b}`, b === 'c' ? { 'c.txt': '', BREAK: '' } : { [`${b}.txt`]: '' }, {
      pr: { number: i + 1, title: `feat: ${b}`, body: '' },
    });
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /culprit feat\/c: fails at stage tests/);
  assert.match(out(r), /bisect \S+: feat\/a, feat\/b PASS/);
  assert.match(out(r), /bisect \S+: feat\/a, feat\/b, feat\/c FAIL at stage tests/);
  const gates = w.gates();
  assert.equal(gates.length, 4, 'full train, two bisect steps, then the train without the culprit');
  assert.deepEqual(
    gates.map((g) => g.status),
    [true, false, false, true],
    'only trains that may merge post keel/gate',
  );
  assert.ok(!gates[3].files.includes('BREAK') && gates[3].files.includes('d.txt'));
  assert.match(out(r), /MERGED feat\/a, feat\/b, feat\/d/);
  assert.equal(w.gh().prs.find((p) => p.number === 3).state, 'OPEN');
  const failed = JSON.parse(readFileSync(join(w.stateDir, 'failed.json'), 'utf8'));
  assert.equal(failed['feat/c'].stage, 'tests');
  const pushes = w.calls('gh');
  assert.equal(pushes.filter((c) => c.args[1] === 'create').length, 1, 'one PR, for the passing train');
  const remote = w.g(w.dir, '--git-dir', join(w.dir, 'remote.git'), 'branch', '--list', 'train/*');
  assert.equal(remote.split('\n').filter(Boolean).length, 1, 'the failed train branch was deleted');
  const again = w.ship(w.primary);
  assert.match(out(again), /SKIPPED feat\/c: failed train \S+ at stage tests; push a fix/);
  assert.equal(w.gates().length, 4, 'an unchanged culprit is not gated again');
});

test('REQ-SHIP-6 a train that fails with no member to blame stops BLOCKED; a first member is blamed only when another passes alone', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': '' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  w.branch('feat/b', { 'b.txt': '' }, { pr: { number: 2, title: 'feat: b', body: '' } });
  writeFileSync(join(w.primary, 'BREAK'), ''); // a broken base: every gate fails
  w.g(w.primary, 'add', '-A');
  w.g(w.primary, 'commit', '-q', '-m', 'chore: break main');
  w.g(w.primary, 'push', '-q', 'origin', 'HEAD:main');
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /BLOCKED every member fails alone at stage tests/);
  assert.ok(!existsSync(join(w.stateDir, 'failed.json')), 'nobody is blamed');
  assert.equal(w.gh().prs.filter((p) => p.headRefName.startsWith('train/')).length, 0);

  const first = world();
  first.branch('feat/a', { 'a.txt': '', BREAK: '' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  first.branch('feat/b', { 'b.txt': '' }, { pr: { number: 2, title: 'feat: b', body: '' } });
  const f = first.ship(first.primary);
  assert.match(out(f), /bisect \S+: feat\/b alone PASS/);
  assert.match(out(f), /culprit feat\/a: fails at stage tests/);
  assert.match(out(f), /MERGED feat\/b/);

  const single = world();
  single.branch('feat/a', { 'a.txt': '', BREAK: '' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  const s1 = single.ship(single.primary);
  assert.match(out(s1), /culprit feat\/a: fails at stage tests/);
  assert.equal(single.gates().length, 1, 'a one-branch train is not gated again');
  assert.match(out(single.ship(single.primary)), /SKIPPED feat\/a: failed train/);
  assert.equal(single.gates().length, 1, 'nor on the next run');

  const twoBad = world();
  for (const [i, b] of ['a', 'b', 'c'].entries())
    twoBad.branch(`feat/${b}`, b === 'c' ? { 'c.txt': '' } : { [`${b}.txt`]: '', [`BREAK_${b}`]: '' }, {
      pr: { number: i + 1, title: `feat: ${b}`, body: '' },
    });
  const t = twoBad.ship(twoBad.primary);
  assert.match(out(t), /bisect \S+: feat\/c alone PASS/);
  assert.match(out(t), /culprit feat\/a/);
  assert.match(out(t), /culprit feat\/b/);
  assert.match(out(t), /MERGED feat\/c/);
});

test('REQ-SHIP-1 a member is the newer of the local branch and its pushed head; a diverged branch is skipped', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': '' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  w.branch('feat/d', { 'd.txt': '' }, { pr: { number: 2, title: 'feat: d', body: '' } });
  const other = join(w.dir, 'other');
  execFileSync('git', ['clone', '-q', join(w.dir, 'remote.git'), other], { env: w.env });
  for (const [b, f] of [
    ['feat/a', 'a2.txt'],
    ['feat/d', 'd2.txt'],
  ]) {
    w.g(other, 'checkout', '-q', b);
    writeFileSync(join(other, f), '');
    w.g(other, 'add', '-A');
    w.g(other, 'commit', '-q', '-m', `feat: ${f}`);
    w.g(other, 'push', '-q', 'origin', b);
  }
  w.g(w.primary, 'checkout', '-q', 'feat/d');
  writeFileSync(join(w.primary, 'd3.txt'), '');
  w.g(w.primary, 'add', '-A');
  w.g(w.primary, 'commit', '-q', '-m', 'feat: d3 here');
  w.g(w.primary, 'checkout', '-q', 'main');
  const r = w.ship(w.primary);
  assert.match(out(r), /SKIPPED feat\/d: feat\/d here and on origin have diverged/);
  const [gate] = w.gates();
  assert.ok(gate.files.includes('a2.txt'), 'the pushed head, not the stale local branch, is merged');
});

test('REQ-SHIP-7 status lists the queue and the last results', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': '' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  w.branch('feat/q', { 'q.txt': '' });
  assert.equal(w.ship(w.primary).status, 0);
  w.ship('add', w.primary, 'feat/q', w.card('q', 'kind: chore\nsize: S'), 'chore: q', w.body('q', ''));
  const s = w.ship('status');
  assert.equal(s.status, 0, out(s));
  assert.match(s.stdout, /^app$/m);
  assert.match(s.stdout, /queue: feat\/q/);
  assert.match(s.stdout, /train \S+ merged https:\/\/github\.com\/o\/app\/pull\/\d+ \[feat\/a\]/);
  writeFileSync(join(w.stateDir, 'current.json'), JSON.stringify({ train: 'x', step: 'gate', members: ['feat/q'], pid: 999999 }));
  assert.match(w.ship('status', w.primary).stdout, /current: train x \(gate\) feat\/q \[stale: pid gone\]/);
});

test('REQ-SHIP-8 ship is a keel subcommand with no binary of its own, and never force-pushes, uses --admin, or skips hooks', () => {
  // machine-setup's setup linked scripts/ship.mjs to ~/.local/bin/ship; in keel, `keel ship` is the only entry.
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.bin, { keel: 'bin/keel.js' });
  const src = readFileSync(join(ROOT, 'src', 'ship.js'), 'utf8');
  assert.doesNotMatch(src, /'push'[^\n]*'--force'|--force-with-lease|'-f'/);
  assert.doesNotMatch(src, /--admin|--no-verify/);
});

test('REQ-SHIP-5 ship waits while GitHub reports BLOCKED after the reported checks passed, then merges', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: '' } });
  w.setMergeStates(['BLOCKED', 'BLOCKED', 'CLEAN']);
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  const gh = w.calls('gh').map((c) => c.args[1]);
  assert.equal(gh.filter((c) => c === 'checks').length, 3, 'checks are watched again after each BLOCKED');
  assert.equal(gh.filter((c) => c === 'view').length, 3);
  assert.ok(gh.lastIndexOf('view') < gh.indexOf('merge'), 'merge comes only after GitHub says the PR can merge');
  assert.equal(w.gh().prs.find((p) => p.headRefName.startsWith('train/')).state, 'MERGED');
});

test('REQ-SHIP-5 a PR that stays BLOCKED is left open and ship exits 1 without merging', () => {
  const w = world();
  w.env.SHIP_BLOCKED_POLLS = '2';
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: '' } });
  w.setMergeStates(['BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED']);
  const r = w.ship(w.primary);
  assert.equal(r.status, 1);
  assert.match(out(r), /still BLOCKED after every reported check passed/);
  assert.equal(w.calls('gh').filter((c) => c.args[1] === 'merge').length, 0);
  assert.equal(w.gh().prs.find((p) => p.headRefName.startsWith('train/')).state, 'OPEN');
});

test('REQ-SHIP-5 ship watches every check, waits through "no checks reported" while BLOCKED, then merges', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: '' } });
  const s = w.gh();
  s.noChecks = 30;
  s.mergeStates = Array(30).fill('BLOCKED');
  writeFileSync(join(w.dir, 'gh.json'), JSON.stringify(s));
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  const checks = w.calls('gh').filter((c) => c.args[1] === 'checks');
  assert.ok(
    checks.every((c) => !c.args.includes('--required')),
    'every check is watched, not only the required ones',
  );
  assert.ok(checks.length > 21, 'more polls than the old fixed 20 for a check that registers late');
  assert.equal(w.gh().prs.find((p) => p.headRefName.startsWith('train/')).state, 'MERGED');
});

test('REQ-SHIP-5 a failed non-required check (UNSTABLE) still merges', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: '' } });
  w.setChecksFail(true);
  w.setMergeStates(['UNSTABLE']);
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.equal(w.gh().prs.find((p) => p.headRefName.startsWith('train/')).state, 'MERGED');
});

test('REQ-SHIP-5 ship waits for checks to register before a CLEAN merge state counts', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: '' } });
  const s = w.gh();
  s.noChecks = 3;
  writeFileSync(join(w.dir, 'gh.json'), JSON.stringify(s));
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  const gh = w.calls('gh').map((c) => c.args[1]);
  assert.equal(gh.filter((c) => c === 'checks').length, 4, 'checks are watched until they register');
  assert.equal(gh.filter((c) => c === 'view').length, 1, 'the merge state is read only after checks registered');
});

test('REQ-SHIP-11 a failed gh pr create is tried again, and the train still merges', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: '' } });
  w.setGh({ createFails: 2 });
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.equal(w.calls('gh').filter((c) => c.args[1] === 'create').length, 3);
  const trains = w.gh().prs.filter((p) => p.headRefName.startsWith('train/'));
  assert.equal(trains.length, 1);
  assert.equal(trains[0].state, 'MERGED');
  assert.equal(w.calls('keel').length, 1, 'the gate is not run again');
});

test('REQ-SHIP-11 when GitHub made the PR but reported an error, ship uses that PR and opens no second one', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: '' } });
  w.setGh({ createFails: 1, createFailsAfterCreate: true });
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /gh pr create failed, but .* is open from train\//);
  assert.equal(w.calls('gh').filter((c) => c.args[1] === 'create').length, 1);
  const trains = w.gh().prs.filter((p) => p.headRefName.startsWith('train/'));
  assert.equal(trains.length, 1);
  assert.equal(trains[0].state, 'MERGED');
});

test('REQ-SHIP-11 after SHIP_CREATE_TRIES failures ship exits 1 and names the pushed, gated branch', () => {
  const w = world();
  w.env.SHIP_CREATE_TRIES = '2';
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: '' } });
  w.setGh({ createFails: 5 });
  const r = w.ship(w.primary);
  assert.equal(r.status, 1);
  assert.match(out(r), /gh pr create failed 2 times .*train\/.* is pushed and gated/);
  assert.equal(w.calls('gh').filter((c) => c.args[1] === 'merge').length, 0);
});

test('REQ-SHIP-11 when the PR lookup also fails, ship tries the create again instead of stopping', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 11, title: 'feat: a', body: '' } });
  w.setGh({ createFails: 1, listFails: 1 });
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.equal(w.calls('gh').filter((c) => c.args[1] === 'create').length, 2);
  assert.equal(w.gh().prs.find((p) => p.headRefName.startsWith('train/')).state, 'MERGED');
});

/** A train whose CI failed once, as games PR #61 on 2026-11-25: the run exits 1 and leaves the train PR open. */
function redOnce() {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' }, { pr: { number: 1, title: 'feat: a', body: 'Closes BUI-1' } });
  assert.equal(w.ship('add', w.primary, 'feat/a', w.card('a', 'kind: feature\nsize: S'), 'feat: a', w.body('a', 'Closes BUI-1')).status, 0);
  w.setChecksFail(true);
  const first = w.ship(w.primary);
  assert.equal(first.status, 1, out(first));
  const train = w.gh().prs.find((p) => p.headRefName.startsWith('train/'));
  assert.equal(train.state, 'OPEN');
  return { w, train, gated: w.gates()[0].head };
}

test('REQ-SHIP-12 an open train PR that went green on its gated head is merged, then the new train ships', () => {
  const { w, train, gated } = redOnce();
  // While the rerun's checks still run, ship refuses as before and keeps the recorded train.
  w.setChecksFail(false);
  w.setChecksPending(true);
  const pending = w.ship(w.primary);
  assert.equal(pending.status, 1, out(pending));
  assert.match(out(pending), /is still open/);
  w.setChecksPending(false);
  w.branch('feat/b', { 'b.txt': 'b\n' });
  assert.equal(w.ship('add', w.primary, 'feat/b', w.card('b', 'kind: feature\nsize: S'), 'feat: b', w.body('b', 'Closes BUI-2')).status, 0);
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  const id = train.headRefName.slice('train/'.length);
  assert.match(out(r), new RegExp(`finished train ${id} from an earlier run`));
  const merges = w.calls('gh').filter((c) => c.args[1] === 'merge');
  assert.deepEqual(merges[0].args, ['pr', 'merge', train.url, '--squash', '--match-head-commit', gated]);
  assert.equal(w.gh().prs.find((p) => p.number === train.number).state, 'MERGED');
  const member = w.gh().prs.find((p) => p.number === 1);
  assert.equal(member.state, 'CLOSED');
  assert.match(member.comment, new RegExp(train.url));
  assert.ok(!existsSync(join(w.stateDir, 'queue', `${encodeURIComponent('feat/a')}.json`)), 'the earlier members leave the queue');
  assert.equal(w.gates().length, 2, 'one gate for the earlier train, one for the new one');
  assert.match(w.gates()[1].card, /## Members\n\n- feat\/b\n\n/);
  const next = w.gh().prs.find((p) => p.headRefName.startsWith('train/') && p.number !== train.number);
  assert.equal(next.state, 'MERGED');
  assert.match(out(r), new RegExp(`MERGED feat/a, feat/b via ${train.url}, ${next.url}`));
  assert.ok(!existsSync(join(w.stateDir, 'current.json')), 'no train is recorded as open after both merged');
  const again = w.ship(w.primary);
  assert.equal(again.status, 0, out(again));
  assert.match(out(again), /nothing to ship/);
});

test('REQ-SHIP-13 an open green train PR whose head moved off the gated head is refused, naming both commits', () => {
  const { w, train, gated } = redOnce();
  w.g(w.primary, 'fetch', '-q', 'origin', train.headRefName);
  const moved = w.g(w.primary, 'commit-tree', 'FETCH_HEAD^{tree}', '-p', 'FETCH_HEAD', '-m', 'chore: pushed by hand');
  w.g(w.primary, 'push', '-q', 'origin', `${moved}:refs/heads/${train.headRefName}`);
  w.setChecksFail(false);
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), new RegExp(`${train.url}.*head ${moved}.*gated head ${gated}`));
  assert.equal(w.gh().prs.find((p) => p.number === train.number).state, 'OPEN');
  assert.equal(w.calls('gh').filter((c) => c.args[1] === 'merge').length, 0);
  assert.equal(w.gates().length, 1, 'no second train over it');
});

test('REQ-SHIP-12 a green open train PR with no recorded gated head, or that GitHub cannot merge, is refused', () => {
  const { w, train } = redOnce();
  w.setChecksFail(false);
  w.setMergeStates(['DIRTY']);
  const dirty = w.ship(w.primary);
  assert.equal(dirty.status, 1, out(dirty));
  assert.match(out(dirty), new RegExp(`${train.url} is still open \\(merge state DIRTY\\)`));
  const file = join(w.stateDir, 'current.json');
  const { head, ...legacy } = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(head, 'deliver records the gated head');
  writeFileSync(file, JSON.stringify(legacy)); // state written before ship recorded the gated head
  const old = w.ship(w.primary);
  assert.equal(old.status, 1, out(old));
  assert.match(out(old), /no gated head recorded/);
  assert.equal(w.calls('gh').filter((c) => c.args[1] === 'merge').length, 0);
  assert.equal(w.gates().length, 1);
  // Closed by hand: the recorded open train is forgotten even by a run that ships nothing.
  w.setGh({ prs: w.gh().prs.map((p) => (p.number === train.number ? { ...p, state: 'CLOSED' } : p)) });
  const after = w.ship(w.primary, 'main');
  assert.equal(after.status, 0, out(after));
  assert.match(out(after), /nothing to ship/);
  assert.ok(!existsSync(file), 'a train PR closed by hand is no longer recorded as open');
});

test('REQ-SHIP-14 the failing stage is read from keel gate lines printed as `keel: FAIL <stage>`, not recorded as `exit 1`', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': '' }, { pr: { number: 1, title: 'feat: a', body: '' } });
  w.branch('feat/b', { 'b.txt': '', 'BREAK-KEEL': '' }, { pr: { number: 2, title: 'feat: b', body: '' } });
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /culprit feat\/b: fails at stage test\b/);
  assert.doesNotMatch(out(r), /stage exit 1/);
  const failed = JSON.parse(readFileSync(join(w.stateDir, 'failed.json'), 'utf8'));
  assert.equal(failed['feat/b'].stage, 'test');
});

test('REQ-SHIP-15 a named branch that the finished earlier train merged is not put in the next train', () => {
  const { w, train } = redOnce();
  w.setChecksFail(false);
  w.setGh({ squash: true });
  w.branch('feat/b', { 'b.txt': 'b\n' });
  const r = w.ship(w.primary, 'feat/a', 'feat/b');
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), new RegExp(`finished train ${train.headRefName.slice('train/'.length)} from an earlier run`));
  assert.match(out(r), /feat\/a: merged by train \S+ from an earlier run; not trained again/);
  assert.equal(w.gates().length, 2, 'one gate for the earlier train, one for feat/b alone');
  assert.match(w.gates()[1].card, /## Members\n\n- feat\/b\n\n/);
  assert.doesNotMatch(out(r), /FAILED feat\/a/);
});

test('REQ-SHIP-23 a keel/<ID> member with no Closes line gets one in the train PR body; one that has it is not doubled', () => {
  const w = world();
  w.branch('keel/BUI-7', { 'a.txt': 'a\n' }, { msg: 'fix: a' });
  w.branch('keel/BUI-8', { 'b.txt': 'b\n' }, { msg: 'fix: b' });
  w.branch('feat/c', { 'c.txt': 'c\n' }, { msg: 'feat: c' });
  const card = (n) => w.card(n, 'kind: bug\nsize: S');
  assert.equal(w.ship('add', w.primary, 'keel/BUI-7', card('a'), 'fix: a', w.body('a', '')).status, 0);
  assert.equal(w.ship('add', w.primary, 'keel/BUI-8', card('b'), 'fix: b', w.body('b', 'Fixes b.\n\nCloses BUI-8')).status, 0);
  assert.equal(w.ship('add', w.primary, 'feat/c', card('c'), 'feat: c', w.body('c', 'Adds c.')).status, 0);
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  const train = w.gh().prs.find((p) => p.headRefName.startsWith('train/'));
  assert.match(train.body, /Closes BUI-7/);
  assert.equal(train.body.match(/Closes BUI-8/g).length, 1);
  assert.doesNotMatch(train.body.split('## feat: c')[1], /Closes/);
});

/** Write the card record a passing `keel run <id>` leaves for `repo` under `keelState` (REQ-CHAIN-22). */
function writeBuilt(keelState, repo, record) {
  const saved = process.env.KEEL_STATE_DIR;
  process.env.KEEL_STATE_DIR = keelState;
  try {
    const file = builtCardFile(repo, record.id);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(record));
    return file;
  } finally {
    if (saved === undefined) delete process.env.KEEL_STATE_DIR;
    else process.env.KEEL_STATE_DIR = saved;
  }
}

test('REQ-SHIP-26 a keel/<ID> branch with no queued card is gated with the card its passing keel run recorded', () => {
  const w = world();
  const keelState = join(w.dir, 'keel-state');
  w.env.KEEL_STATE_DIR = keelState;
  w.branch('keel/BUI-7', { 'src/crop.js': 'crop\n', 'test/old.test.js': 'renamed\n' }, { msg: 'fix(BUI-7): crop' });
  w.branch('keel/BUI-8', { 'b.txt': 'b\n' }, { msg: 'fix(BUI-8): b' });
  // ship finds its primary checkout through git, which gives the real path; keel run keys the record the same way.
  writeBuilt(keelState, realpathSync(w.primary), {
    id: 'BUI-7',
    title: 'BUI-7: Crop to the common area',
    kind: 'bug',
    size: 'M',
    paths: ['src/crop.js', 'test/crop.test.js'],
    newPaths: ['test/crop.test.js'],
    allowEdits: ['test/old.test.js'],
    acceptance: [],
    heldOut: null,
    text: '# BUI-7: Crop to the common area\n\n## Requirements\n\n- REQ-CROP-1: crop shall keep the common area.\n',
  });
  const r = w.ship(w.primary, 'keel/BUI-7', 'keel/BUI-8');
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /keel\/BUI-7: no queued card; using the card keel run BUI-7 was gated with/);
  assert.match(out(r), /keel\/BUI-8: no queued card and no keel run record; the card is derived from its commits, with no allowEdits/);
  const [gate] = w.gates();
  assert.match(gate.card, /^allowEdits: test\/old\.test\.js$/m, 'the train keeps the allowEdits the card was gated with');
  assert.match(gate.card, /^size: M$/m);
  assert.doesNotMatch(gate.card, /^paths:/m, 'keel/BUI-8 is derived and unscoped, so the train is unscoped');
  assert.match(gate.card, /REQ-CROP-1: crop shall keep the common area/);

  // A record that is not JSON is named, and the branch ships with a derived card, as with no record.
  const bad = world();
  const badState = join(bad.dir, 'keel-state');
  bad.env.KEEL_STATE_DIR = badState;
  bad.branch('keel/BUI-9', { 'c.txt': 'c\n' }, { msg: 'fix(BUI-9): c' });
  const file = writeBuilt(badState, realpathSync(bad.primary), { id: 'BUI-9' });
  writeFileSync(file, '{ not json');
  const b = bad.ship(bad.primary, 'keel/BUI-9');
  assert.equal(b.status, 0, out(b));
  assert.match(out(b), new RegExp(`keel/BUI-9: cannot read the card record ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `));
  assert.match(bad.gates()[0].card, /^kind: bug$/m);
});

// ---- from machine-setup test/ship-net-retry.test.js ----

const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

/**
 * A repo with nothing queued, and a `git` on PATH whose first `fails` fetches print `message` and exit 128, as git does
 * when the network drops (round 3 of 2026-11-29 lost the games, podium-finder and keel trains this way).
 */
function netWorld(fails, message) {
  const dir = tmp('ship-net-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const gitconfig = join(dir, 'gitconfig');
  writeFileSync(gitconfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const env = {
    ...process.env,
    HOME: dir,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    SHIP_STATE_DIR: join(dir, 'state'),
    SHIP_TMPDIR: dir,
    SHIP_POLL_MS: '0',
    SHIP_NET_WAIT_MS: '0',
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const g = (cwd, ...args) => execFileSync(REAL_GIT, args, { cwd, env, encoding: 'utf8' }).trim();
  g(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  mkdirSync(join(dir, 'work'));
  g(dir, 'clone', '-q', remote, primary);
  writeFileSync(join(primary, 'README.md'), 'base\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  const count = join(dir, 'fetches');
  writeFileSync(count, '0');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
case " $* " in *" fetch "*)
  n=$(cat '${count}'); echo $((n + 1)) > '${count}'
  if [ "$n" -lt ${fails} ]; then echo "fatal: unable to access 'https://github.com/o/app.git/': ${message}" >&2; exit 128; fi;;
esac
exec '${REAL_GIT}' "$@"
`,
  );
  chmodSync(join(bin, 'git'), 0o755);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\n[ "$1 $2" = "pr list" ] && echo "[]" && exit 0\nexit 1\n');
  chmodSync(join(bin, 'gh'), 0o755);
  return {
    primary,
    fetches: () => Number(readFileSync(count, 'utf8')),
    ship: (...args) =>
      spawnSync(process.execPath, [KEEL, 'ship', ...args], {
        cwd: dir,
        env: { ...env, PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8',
      }),
  };
}

test('REQ-SHIP-16 a git call that fails on a dropped connection is tried again, and the run goes on', () => {
  for (const message of ['Recv failure: Connection reset by peer', 'Error in the HTTP2 framing layer', 'unexpected EOF']) {
    const w = netWorld(2, message);
    const r = w.ship(w.primary);
    assert.equal(w.fetches(), 3, `${message}: two failures, then the third fetch works`);
    assert.doesNotMatch(r.stderr, /fetch .* failed/, r.stderr);
    assert.match(r.stdout, /ship: network error on git fetch \(try 1 of 4\), trying again/);
  }
});

test('REQ-SHIP-16 a network error that does not clear fails after SHIP_NET_TRIES tries; any other error is not tried again', () => {
  const w = netWorld(99, 'Could not resolve host: github.com');
  const r = w.ship(w.primary);
  assert.notEqual(r.status, 0);
  assert.equal(w.fetches(), 4);
  assert.match(r.stderr, /git fetch -q --prune origin failed \(exit 128\)/);

  const other = netWorld(99, 'Authentication failed');
  const r2 = other.ship(other.primary);
  assert.notEqual(r2.status, 0);
  assert.equal(other.fetches(), 1, 'an auth error is not a network error');
});

// ---- from machine-setup test/ship-empty-branch.test.js ----

/**
 * A repo with a bare origin, real git, and stub `keel` and `gh` on PATH. The stub keel logs each gate's card and passes;
 * the stub gh has no open PRs, creates one, reports it green and "merges" it by pushing its head to main.
 */
function emptyBranchWorld() {
  const dir = tmp('ship-empty-');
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
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  g(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  mkdirSync(join(dir, 'work'));
  g(dir, 'clone', '-q', remote, primary);
  writeFileSync(join(primary, 'README.md'), 'base\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  const stub = (name, body) => {
    writeFileSync(
      join(bin, name),
      `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const dir = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
const opt = (k) => a[a.indexOf(k) + 1];
${body}
`,
    );
    chmodSync(join(bin, name), 0o755);
  };
  stub(
    'keel',
    `fs.appendFileSync(dir + '/gates.log', JSON.stringify({ card: fs.readFileSync(opt('--card'), 'utf8') }) + '\\n');
console.log('PASS tests');`,
  );
  stub(
    'gh',
    `const file = dir + '/gh.json';
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  prs.push({ number, url, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: '', state: 'OPEN' });
  fs.writeFileSync(file, JSON.stringify(prs)); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'checks') process.exit(0);
if (a[0] === 'pr' && a[1] === 'view') { console.log('CLEAN'); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'merge') {
  const pr = prs.find((p) => p.url === a[2]);
  execFileSync('git', ['push', '-q', 'origin', opt('--match-head-commit') + ':refs/heads/' + pr.base]);
  pr.state = 'MERGED'; fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
process.exit(1);`,
  );
  const file = (name, text) => {
    const f = join(dir, name);
    writeFileSync(f, text);
    return f;
  };
  return {
    dir,
    primary,
    g,
    ship: (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' }),
    /** Queue `branch` with a card and PR body through `ship add`. */
    queue(branch, kind) {
      const slug = branch.replace(/\W/g, '-');
      const card = file(`${slug}.md`, `# ${branch}\n\nkind: ${kind}\nsize: S\n\n## Requirements\n\n- do ${branch}\n`);
      const r = this.ship('add', primary, branch, card, `${kind === 'bug' ? 'fix' : 'feat'}: ${branch}`, file(`${slug}.body.md`, ''));
      assert.equal(r.status, 0, r.stdout + r.stderr);
    },
    /**
     * As on 2026-11-30 (`fix/2150-hud-colour`): `branch` adds a file, its change lands on main by a squash merge (a new
     * commit, so the branch is not an ancestor of main), and the branch then merges main: its tree equals origin/main.
     */
    alreadyMerged(branch) {
      g(primary, 'checkout', '-q', '-b', branch, 'origin/main');
      writeFileSync(join(primary, 'hud.txt'), 'colour\n');
      g(primary, 'add', '-A');
      g(primary, 'commit', '-q', '-m', 'fix: hud colour');
      g(primary, 'push', '-q', 'origin', branch);
      const squash = g(primary, 'commit-tree', `${branch}^{tree}`, '-p', 'origin/main', '-m', 'fix: hud colour (#80)');
      g(primary, 'push', '-q', 'origin', `${squash}:refs/heads/main`);
      g(primary, 'fetch', '-q', 'origin');
      g(primary, 'merge', '-q', '--no-edit', 'origin/main');
      g(primary, 'push', '-q', 'origin', branch);
      g(primary, 'checkout', '-q', 'main');
      g(primary, 'merge', '-q', '--ff-only', 'origin/main');
    },
    /** A branch off origin/main with one commit adding `name`.txt. */
    real(branch, name) {
      g(primary, 'checkout', '-q', '-b', branch, 'origin/main');
      writeFileSync(join(primary, `${name}.txt`), `${name}\n`);
      g(primary, 'add', '-A');
      g(primary, 'commit', '-q', '-m', `feat: ${name}`);
      g(primary, 'push', '-q', 'origin', branch);
      g(primary, 'checkout', '-q', 'main');
    },
    gates: () =>
      existsSync(join(dir, 'gates.log'))
        ? readFileSync(join(dir, 'gates.log'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [],
    queued: (branch) => existsSync(join(dir, 'state', 'app', 'queue', `${encodeURIComponent(branch)}.json`)),
    failed: () => {
      const f = join(dir, 'state', 'app', 'failed.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
    },
  };
}

test('REQ-SHIP-17 a queued branch with no change against origin/<base> is dropped from the queue and never gated', () => {
  const w = emptyBranchWorld();
  w.alreadyMerged('fix/2150-hud-colour');
  w.real('feat/real', 'real');
  w.queue('fix/2150-hud-colour', 'bug');
  w.queue('feat/real', 'feature');
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', 'fix/2150-hud-colour', 'origin/main'], { cwd: w.primary });
  assert.equal(ancestor.status, 1, 'fixture: the empty branch is not an ancestor of main, so only its empty diff drops it');
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /ship: fix\/2150-hud-colour has no change against origin\/main; dropped from the queue/);
  const gates = w.gates();
  assert.equal(gates.length, 1, 'one gate, for the real branch only');
  assert.match(gates[0].card, /^- feat\/real$/m);
  assert.doesNotMatch(gates[0].card, /2150-hud-colour/, 'the empty branch is not in the train card');
  assert.equal(w.queued('fix/2150-hud-colour'), false, 'the empty branch left the queue');
  assert.equal(w.queued('feat/real'), false, 'the real branch merged and left the queue');
  assert.equal(w.failed()['fix/2150-hud-colour'], undefined, 'the empty branch is not recorded as failed');
  assert.doesNotMatch(out(r), /FAILED|SKIPPED fix\/2150/, 'the empty branch is not reported failed or skipped');
});

test('REQ-SHIP-17 a named branch with no change runs no gate, and a train of only empty branches ships nothing', () => {
  const w = emptyBranchWorld();
  w.alreadyMerged('fix/2150-hud-colour');
  w.queue('fix/2150-hud-colour', 'bug');
  const r = w.ship(w.primary, 'fix/2150-hud-colour');
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /ship: fix\/2150-hud-colour has no change against origin\/main; dropped from the queue/);
  assert.match(out(r), /nothing to ship/);
  assert.equal(w.gates().length, 0, 'no gate ran');
  assert.equal(w.queued('fix/2150-hud-colour'), false);
  assert.deepEqual(w.failed(), {});
});

// ---- from machine-setup test/ship-squashed-branch.test.js ----

/**
 * A repo with a bare origin, real git, and stub `keel` and `gh` on PATH. The stub keel logs each gate's card and runs
 * `keelBody` (default: pass); the stub gh has no open PRs, creates one, reports it green and "merges" it by pushing its
 * head to main.
 */
function squashedWorld(keelBody = `console.log('PASS tests');`) {
  const dir = tmp('ship-squashed-');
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
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  g(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  mkdirSync(join(dir, 'work'));
  g(dir, 'clone', '-q', remote, primary);
  writeFileSync(join(primary, 'README.md'), 'base\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  const stub = (name, body) => {
    writeFileSync(
      join(bin, name),
      `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const dir = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
const opt = (k) => a[a.indexOf(k) + 1];
${body}
`,
    );
    chmodSync(join(bin, name), 0o755);
  };
  stub(
    'keel',
    `fs.appendFileSync(dir + '/gates.log', JSON.stringify({ card: fs.readFileSync(opt('--card'), 'utf8'), status: a.includes('--status') }) + '\\n');
${keelBody}`,
  );
  stub(
    'gh',
    `const file = dir + '/gh.json';
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  prs.push({ number, url, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: '', state: 'OPEN' });
  fs.writeFileSync(file, JSON.stringify(prs)); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'checks') process.exit(0);
if (a[0] === 'pr' && a[1] === 'view') { console.log('CLEAN'); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'merge') {
  const pr = prs.find((p) => p.url === a[2]);
  execFileSync('git', ['push', '-q', 'origin', opt('--match-head-commit') + ':refs/heads/' + pr.base]);
  pr.state = 'MERGED'; fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
process.exit(1);`,
  );
  const file = (name, text) => {
    const f = join(dir, name);
    writeFileSync(f, text);
    return f;
  };
  return {
    dir,
    primary,
    g,
    ship: (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' }),
    /** Queue `branch` with a card and PR body through `ship add`. */
    queue(branch, kind) {
      const slug = branch.replace(/\W/g, '-');
      const card = file(`${slug}.md`, `# ${branch}\n\nkind: ${kind}\nsize: S\n\n## Requirements\n\n- do ${branch}\n`);
      const r = this.ship('add', primary, branch, card, `${kind === 'bug' ? 'fix' : 'feat'}: ${branch}`, file(`${slug}.body.md`, ''));
      assert.equal(r.status, 0, r.stdout + r.stderr);
    },
    /**
     * As keel/BUI-2297 on 2026-11-30: `branch` adds a file, a train squash-merges its change to main (a new commit, so
     * the branch is not an ancestor of main), and the branch is never updated: it keeps its old merge base, so the
     * three-dot diff against main still shows the change.
     */
    squashed(branch) {
      g(primary, 'checkout', '-q', '-b', branch, 'origin/main');
      writeFileSync(join(primary, 'squashed.txt'), 'squashed\n');
      g(primary, 'add', '-A');
      g(primary, 'commit', '-q', '-m', 'fix: squashed change');
      g(primary, 'push', '-q', 'origin', branch);
      const squash = g(primary, 'commit-tree', `${branch}^{tree}`, '-p', 'origin/main', '-m', 'fix: merge train (#90)');
      g(primary, 'push', '-q', 'origin', `${squash}:refs/heads/main`);
      g(primary, 'fetch', '-q', 'origin');
      g(primary, 'checkout', '-q', 'main');
      g(primary, 'merge', '-q', '--ff-only', 'origin/main');
    },
    /** A branch off origin/main with one commit adding `name`.txt. */
    real(branch, name) {
      g(primary, 'checkout', '-q', '-b', branch, 'origin/main');
      writeFileSync(join(primary, `${name}.txt`), `${name}\n`);
      g(primary, 'add', '-A');
      g(primary, 'commit', '-q', '-m', `feat: ${name}`);
      g(primary, 'push', '-q', 'origin', branch);
      g(primary, 'checkout', '-q', 'main');
    },
    gates: () =>
      existsSync(join(dir, 'gates.log'))
        ? readFileSync(join(dir, 'gates.log'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [],
    queued: (branch) => existsSync(join(dir, 'state', 'app', 'queue', `${encodeURIComponent(branch)}.json`)),
    failed: () => {
      const f = join(dir, 'state', 'app', 'failed.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
    },
    results: () => {
      const f = join(dir, 'state', 'app', 'results.jsonl');
      return existsSync(f)
        ? readFileSync(f, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [];
    },
    remoteBranches: () => g(primary, 'ls-remote', '--heads', 'origin'),
  };
}

test('REQ-SHIP-19 a squash-merged branch that never merged main back is dropped and never gated', () => {
  const w = squashedWorld();
  w.squashed('keel/BUI-2297');
  w.real('feat/real', 'real');
  w.queue('keel/BUI-2297', 'bug');
  w.queue('feat/real', 'feature');
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', 'keel/BUI-2297', 'origin/main'], { cwd: w.primary });
  assert.equal(ancestor.status, 1, 'fixture: the squashed branch is not an ancestor of main');
  const threeDot = spawnSync('git', ['diff', '--quiet', 'origin/main...keel/BUI-2297'], { cwd: w.primary });
  assert.equal(threeDot.status, 1, 'fixture: the three-dot diff still shows the change, as after a real squash merge');
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /ship: keel\/BUI-2297 has no change against origin\/main; dropped from the queue/);
  const gates = w.gates();
  assert.equal(gates.length, 1, 'one gate, for the real branch only');
  assert.match(gates[0].card, /^- feat\/real$/m);
  assert.doesNotMatch(gates[0].card, /BUI-2297/, 'the squashed branch is not in the train card');
  assert.equal(w.queued('keel/BUI-2297'), false, 'the squashed branch left the queue');
  assert.equal(w.queued('feat/real'), false, 'the real branch merged and left the queue');
  assert.equal(w.failed()['keel/BUI-2297'], undefined, 'the squashed branch is not recorded as failed');
  assert.doesNotMatch(out(r), /FAILED|SKIPPED keel\/BUI-2297/);
});

test('REQ-SHIP-19 a named squash-merged branch alone runs no gate and ships nothing', () => {
  const w = squashedWorld();
  w.squashed('keel/BUI-2297');
  w.queue('keel/BUI-2297', 'bug');
  const r = w.ship(w.primary, 'keel/BUI-2297');
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /ship: keel\/BUI-2297 has no change against origin\/main; dropped from the queue/);
  assert.match(out(r), /nothing to ship/);
  assert.equal(w.gates().length, 0, 'no gate ran');
  assert.equal(w.queued('keel/BUI-2297'), false);
  assert.deepEqual(w.failed(), {});
});

test('REQ-SHIP-19 a branch whose merge with the base conflicts is kept for the train to report', () => {
  const w = squashedWorld();
  w.real('feat/a', 'shared');
  w.g(w.primary, 'checkout', '-q', '-b', 'feat/b', 'origin/main');
  writeFileSync(join(w.primary, 'shared.txt'), 'other\n');
  w.g(w.primary, 'add', '-A');
  w.g(w.primary, 'commit', '-q', '-m', 'feat: other shared');
  w.g(w.primary, 'push', '-q', 'origin', 'HEAD:main');
  w.g(w.primary, 'checkout', '-q', 'main');
  w.g(w.primary, 'fetch', '-q', 'origin');
  w.g(w.primary, 'merge', '-q', '--ff-only', 'origin/main');
  w.queue('feat/a', 'feature');
  const r = w.ship(w.primary);
  assert.doesNotMatch(out(r), /feat\/a has no change/, 'a conflicting branch is not dropped as unchanged');
  assert.match(out(r), /skip feat\/a: conflicts with the train in shared\.txt/);
  assert.equal(w.gates().length, 0);
});

test('REQ-SHIP-20 a train that fails at changes is not bisected', () => {
  const w = squashedWorld(`console.log('keel: FAIL changes'); console.error('keel: no change against the base'); process.exit(1);`);
  w.real('feat/a', 'a');
  w.real('feat/b', 'b');
  w.real('feat/c', 'c');
  w.queue('feat/a', 'feature');
  w.queue('feat/b', 'feature');
  w.queue('feat/c', 'bug');
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  const gates = w.gates();
  assert.equal(gates.length, 1, 'only the train gate ran: no bisect');
  assert.equal(gates[0].status, true, 'the one gate is the train gate');
  const train = /ship: gate (\S+): keel gate/.exec(out(r))?.[1];
  assert.ok(train, out(r));
  assert.match(out(r), new RegExp(`ship: train ${train} has no change against origin/main; members dropped`));
  assert.doesNotMatch(out(r), /bisect|BLOCKED|FAILED/);
  for (const b of ['feat/a', 'feat/b', 'feat/c']) assert.equal(w.queued(b), false, `${b} left the queue`);
  assert.deepEqual(w.failed(), {}, 'no member recorded as failed');
  const results = w.results();
  assert.equal(results.length, 1);
  assert.notEqual(results[0].outcome, 'blocked');
  assert.notEqual(results[0].outcome, 'failed');
  assert.equal(results[0].culprit, undefined);
  assert.doesNotMatch(w.remoteBranches(), /refs\/heads\/train\//, 'the pushed train branch is deleted');
});

test('REQ-SHIP-20 a train that fails at another stage is still bisected', () => {
  const w = squashedWorld(`console.log('keel: FAIL tests'); process.exit(1);`);
  w.real('feat/a', 'a');
  w.real('feat/b', 'b');
  w.queue('feat/a', 'feature');
  w.queue('feat/b', 'feature');
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /FAIL at stage tests; bisecting/);
  assert.ok(w.gates().length > 1, 'the bisect gated again');
  assert.doesNotMatch(out(r), /members dropped/);
});

// ---- from machine-setup test/ship-add-clears-failed.test.js ----

/**
 * A repo with a bare origin, real git, and stub `keel` and `gh` on PATH. The stub keel logs each gate's card and passes;
 * the stub gh has no open PRs, creates one, reports it green and "merges" it by pushing its head to main.
 */
function addWorld() {
  const dir = tmp('ship-failed-');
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
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  g(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  mkdirSync(join(dir, 'work'));
  g(dir, 'clone', '-q', remote, primary);
  writeFileSync(join(primary, 'README.md'), 'base\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  const stub = (name, body) => {
    writeFileSync(
      join(bin, name),
      `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const dir = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
const opt = (k) => a[a.indexOf(k) + 1];
${body}
`,
    );
    chmodSync(join(bin, name), 0o755);
  };
  stub(
    'keel',
    `fs.appendFileSync(dir + '/gates.log', JSON.stringify({ card: fs.readFileSync(opt('--card'), 'utf8') }) + '\\n');
console.log('PASS tests');`,
  );
  stub(
    'gh',
    `const file = dir + '/gh.json';
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  prs.push({ number, url, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: '', state: 'OPEN' });
  fs.writeFileSync(file, JSON.stringify(prs)); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'close') {
  const pr = prs.find((p) => String(p.number) === a[2] || p.url === a[2]);
  pr.state = 'CLOSED'; fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'checks') process.exit(0);
if (a[0] === 'pr' && a[1] === 'view') { console.log('CLEAN'); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'merge') {
  const pr = prs.find((p) => p.url === a[2]);
  execFileSync('git', ['push', '-q', 'origin', opt('--match-head-commit') + ':refs/heads/' + pr.base]);
  pr.state = 'MERGED'; fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
process.exit(1);`,
  );
  const file = (name, text) => {
    const f = join(dir, name);
    writeFileSync(f, text);
    return f;
  };
  const failedFile = join(dir, 'state', 'app', 'failed.json');
  return {
    primary,
    ship: (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' }),
    /** `ship add` for `branch` with a card of `kind` (a bad kind makes ship reject the card). */
    add(branch, kind) {
      const slug = branch.replace(/\W/g, '-');
      const card = file(`${slug}.md`, `# ${branch}\n\nkind: ${kind}\nsize: S\n\n## Requirements\n\n- do ${branch}\n`);
      return this.ship('add', primary, branch, card, `feat: ${branch}`, file(`${slug}.body.md`, ''));
    },
    /** A branch off origin/main with one commit adding `name`.txt, pushed; returns its head. */
    real(branch, name) {
      g(primary, 'checkout', '-q', '-b', branch, 'origin/main');
      writeFileSync(join(primary, `${name}.txt`), `${name}\n`);
      g(primary, 'add', '-A');
      g(primary, 'commit', '-q', '-m', `feat: ${name}`);
      g(primary, 'push', '-q', 'origin', branch);
      g(primary, 'checkout', '-q', 'main');
      return g(primary, 'rev-parse', branch);
    },
    /** An open member PR from `branch`, so a default `ship <repo>` takes it with keel's derived card. */
    openPr(branch) {
      const f = join(dir, 'gh.json');
      const prs = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : [];
      const url = 'https://github.com/o/app/pull/7';
      prs.push({ number: 7, url, headRefName: branch, base: 'main', title: branch, body: '', state: 'OPEN' });
      writeFileSync(f, JSON.stringify(prs));
    },
    /** Writes `records` (branch -> culprit record) to the repo's failed.json, as markFailed does. */
    markFailed(records) {
      mkdirSync(join(dir, 'state', 'app'), { recursive: true });
      writeFileSync(failedFile, JSON.stringify(records, null, 2));
    },
    failed: () => (existsSync(failedFile) ? JSON.parse(readFileSync(failedFile, 'utf8')) : null),
    failedExists: () => existsSync(failedFile),
    gates: () =>
      existsSync(join(dir, 'gates.log'))
        ? readFileSync(join(dir, 'gates.log'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [],
  };
}

const record = (sha, train) => ({ sha, train, stage: 'locked', at: '2026-11-30T00:00:00.000Z' });

test('REQ-SHIP-18 ship add clears the failed-train record, so ship tries the re-queued branch again', () => {
  const w = addWorld();
  const sha = w.real('keel/BUI-2280', 'sweep');
  // As on 2026-11-30: the branch has an open PR and no queued card, and its train 2026-11-30-1 failed at `locked`.
  w.openPr('keel/BUI-2280');
  w.markFailed({ 'keel/BUI-2280': record(sha, '2026-11-30-1') });
  const skipped = w.ship(w.primary);
  assert.equal(skipped.status, 1, `a skipped branch exits 1: ${out(skipped)}`);
  assert.match(out(skipped), /SKIPPED keel\/BUI-2280: failed train 2026-11-30-1 at stage locked; push a fix/);
  assert.equal(w.gates().length, 0, 'the failed branch is skipped while its record stands');

  // ship add queues it with its own card: the card, not the code, is the fix.
  const r = w.add('keel/BUI-2280', 'bug');
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout, /^ship: cleared failed train 2026-11-30-1 for keel\/BUI-2280$/m);
  assert.deepEqual(w.failed(), {}, 'the branch record is gone from failed.json');

  const shipped = w.ship(w.primary);
  assert.equal(shipped.status, 0, out(shipped));
  assert.doesNotMatch(out(shipped), /SKIPPED keel\/BUI-2280/);
  const gates = w.gates();
  assert.equal(gates.length, 1, 'the re-queued branch was gated in a train');
  assert.match(gates[0].card, /^- do keel\/BUI-2280$/m, 'the train used the new queued card');
  assert.equal(w.failed()['keel/BUI-2280'], undefined, 'the merged branch is not recorded as failed again');
});

test('REQ-SHIP-18 ship add clears a record at an older head and keeps other branches records', () => {
  const w = addWorld();
  w.real('keel/BUI-2281', 'switch');
  w.markFailed({
    'keel/BUI-2281': record('0'.repeat(40), '2026-11-29-2'),
    'keel/other': record('1'.repeat(40), '2026-11-29-3'),
  });
  const r = w.add('keel/BUI-2281', 'chore');
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout, /^ship: cleared failed train 2026-11-29-2 for keel\/BUI-2281$/m);
  assert.deepEqual(Object.keys(w.failed()), ['keel/other'], 'only the added branch record is removed');
});

test('REQ-SHIP-18 ship add with no failed record prints no cleared line and writes no failed.json', () => {
  const w = addWorld();
  w.real('feat/new', 'new');
  const r = w.add('feat/new', 'feature');
  assert.equal(r.status, 0, out(r));
  assert.doesNotMatch(r.stdout, /cleared failed train/);
  assert.equal(w.failedExists(), false, 'no failed.json is created');

  w.markFailed({ 'keel/other': record('1'.repeat(40), '2026-11-29-3') });
  const again = w.add('feat/new', 'feature');
  assert.equal(again.status, 0, out(again));
  assert.doesNotMatch(again.stdout, /cleared failed train/);
  assert.deepEqual(Object.keys(w.failed()), ['keel/other'], 'another branch record is kept');
});

test('REQ-SHIP-18 a rejected ship add keeps the failed record', () => {
  const w = addWorld();
  const sha = w.real('keel/BUI-2280', 'sweep');
  w.markFailed({ 'keel/BUI-2280': record(sha, '2026-11-30-1') });
  const r = w.add('keel/BUI-2280', 'nonsense');
  assert.notEqual(r.status, 0, 'fixture: a card with a bad kind is rejected');
  assert.doesNotMatch(r.stdout, /cleared failed train/);
  assert.equal(w.failed()['keel/BUI-2280'].train, '2026-11-30-1', 'the record stays when nothing was queued');
});

// ---- from machine-setup test/ship-keel-block.test.js ----

/**
 * A repo with a bare origin, real git, and stub `keel` and `gh` on PATH. The stub keel reads the gated card as keel does
 * (header lines before the first `## `, plus the first ```keel block, a field in both is an error) and runs keel's
 * locked-file check: a changed file under `locked/` that the card's allowEdits does not name fails at stage `locked`.
 */
function blockWorld() {
  const dir = tmp('ship-block-');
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
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  g(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  mkdirSync(join(dir, 'work'));
  g(dir, 'clone', '-q', remote, primary);
  mkdirSync(join(primary, 'locked'));
  writeFileSync(join(primary, 'README.md'), 'base\n');
  writeFileSync(join(primary, 'locked', 'policy.json'), '{}\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  const stub = (name, body) => {
    writeFileSync(
      join(bin, name),
      `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const dir = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
const opt = (k) => a[a.indexOf(k) + 1];
${body}
`,
    );
    chmodSync(join(bin, name), 0o755);
  };
  stub(
    'keel',
    `const text = fs.readFileSync(opt('--card'), 'utf8');
const BLOCK = /\`\`\`keel[ \\t]*\\n([\\s\\S]*?)\`\`\`[ \\t]*\\n?/;
const block = BLOCK.exec(text);
const fields = {};
const add = (k, v) => { if (k in fields) { console.log('keel: card: header "' + k + '" is given twice'); process.exit(2); } fields[k] = v.trim(); };
for (const line of (block ? text.replace(BLOCK, '') : text).split(/^## /m)[0].split('\\n')) {
  const m = /^([A-Za-z]+):\\s*(.*)$/.exec(line.trim()); if (m) add(m[1], m[2]);
}
for (const line of (block ? block[1] : '').split('\\n').filter((l) => l.trim())) {
  const m = /^([A-Za-z]+):\\s*(.*)$/.exec(line); if (m) add(m[1], m[2]);
}
const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);
const repo = opt('--repo');
const changed = execFileSync('git', ['diff', '--name-only', opt('--base') + '...HEAD'], { cwd: repo, encoding: 'utf8' }).trim().split('\\n').filter(Boolean);
const refused = changed.filter((f) => f.startsWith('locked/') && !list(fields.allowEdits).includes(f));
const heldFiles = fields.heldOut ? fs.readdirSync(fields.heldOut, { recursive: true }).sort() : [];
fs.appendFileSync(dir + '/gates.log', JSON.stringify({ card: text, fields, heldFiles, refused }) + '\\n');
if (refused.length) { console.log('keel: FAIL locked [{"rule":"locked-file","files":' + JSON.stringify(refused) + '}]'); process.exit(1); }
console.log('keel: PASS tests');`,
  );
  stub(
    'gh',
    `const file = dir + '/gh.json';
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  prs.push({ number, url, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: '', state: 'OPEN' });
  fs.writeFileSync(file, JSON.stringify(prs)); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'close') {
  const pr = prs.find((p) => String(p.number) === a[2] || p.url === a[2]);
  pr.state = 'CLOSED'; fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'checks') process.exit(0);
if (a[0] === 'pr' && a[1] === 'view') { console.log('CLEAN'); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'merge') {
  const pr = prs.find((p) => p.url === a[2]);
  execFileSync('git', ['push', '-q', 'origin', opt('--match-head-commit') + ':refs/heads/' + pr.base]);
  pr.state = 'MERGED'; fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
process.exit(1);`,
  );
  const file = (name, text) => {
    const f = join(dir, name);
    writeFileSync(f, text);
    return f;
  };
  return {
    dir,
    primary,
    ship: (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' }),
    /** `ship add` for `branch` with the card `text`. */
    add(branch, text) {
      const slug = branch.replace(/\W/g, '-');
      return this.ship('add', primary, branch, file(`${slug}.md`, text), `fix: ${branch}`, file(`${slug}.body.md`, ''));
    },
    /** A pushed branch off origin/main with one commit writing `files` (path -> text). */
    change(branch, files) {
      g(primary, 'checkout', '-q', '-b', branch, 'origin/main');
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(primary, path)), { recursive: true });
        writeFileSync(join(primary, path), text);
      }
      g(primary, 'add', '-A');
      g(primary, 'commit', '-q', '-m', `fix: ${branch}`);
      g(primary, 'push', '-q', 'origin', branch);
      g(primary, 'checkout', '-q', 'main');
    },
    /** A branch that edits the locked file locked/policy.json and adds src/<name>.js. */
    lockedChange(branch, name) {
      this.change(branch, { [`src/${name}.js`]: `export const ${name} = 1;\n`, 'locked/policy.json': `{ "${name}": true }\n` });
    },
    gates: () =>
      existsSync(join(dir, 'gates.log'))
        ? readFileSync(join(dir, 'gates.log'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [],
  };
}

const fence = (lines) => `\`\`\`keel\n${lines}\n\`\`\`\n`;
/** The train card's header lines (before its first `## `), in order. */
const header = (card) =>
  card
    .split(/^## /m)[0]
    .split('\n')
    .filter((l) => /^[A-Za-z]+:/.test(l));

const SCOPE = 'paths: src/policy.js, locked/policy.json\nallowEdits: locked/policy.json';

test('REQ-SHIP-21 a train keeps fenced-block paths and allowEdits and passes the locked-file check the source card passes', () => {
  const w = blockWorld();
  w.lockedChange('keel/BUI-2300', 'policy');
  // As on 2026-12-04: Keel passed this card; its scope sits in a fenced keel block under the requirements.
  const card = `# BUI-2300: project policy\nkind: bug\nsize: S\n\n## Requirements\n\n${fence(SCOPE)}\n- keep the policy\n`;
  const r = w.add('keel/BUI-2300', card);
  assert.equal(r.status, 0, out(r));
  const shipped = w.ship(w.primary);
  assert.equal(shipped.status, 0, out(shipped));
  const [gate] = w.gates();
  assert.deepEqual(gate.refused, [], `the train authorizes the locked file the card named:\n${gate.card}`);
  assert.equal(gate.fields.paths, 'src/policy.js, locked/policy.json');
  assert.equal(gate.fields.allowEdits, 'locked/policy.json');
  assert.doesNotMatch(gate.card, /```keel/, 'the member text keeps no keel block, so the train header is the only scope');
  assert.match(gate.card, /^- keep the policy$/m, 'the member text is kept');
});

test('REQ-SHIP-21 a header card and its fenced-block twin give the same train scope', () => {
  const trainHeader = (card) => {
    const w = blockWorld();
    w.lockedChange('keel/BUI-2300', 'policy');
    const r = w.add('keel/BUI-2300', card);
    assert.equal(r.status, 0, out(r));
    const shipped = w.ship(w.primary);
    assert.equal(shipped.status, 0, out(shipped));
    return header(w.gates()[0].card);
  };
  const fromHeader = trainHeader(`# BUI-2300: t\nkind: bug\nsize: S\n${SCOPE}\nacceptance: policy-kept\n\n## Requirements\n\n- x\n`);
  const fromBlock = trainHeader(
    `# BUI-2300: t\n\n## Requirements\n\n${fence(`kind: bug\nsize: S\n${SCOPE}\nacceptance: policy-kept`)}\n- x\n`,
  );
  assert.deepEqual(fromBlock, fromHeader);
  assert.deepEqual(fromHeader, [
    'kind: bug',
    'size: S',
    'paths: src/policy.js, locked/policy.json',
    'allowEdits: locked/policy.json',
    'acceptance: policy-kept',
  ]);
});

test('REQ-SHIP-21 a card mixing header and block fields keeps every field, held-out tests too', () => {
  const w = blockWorld();
  w.lockedChange('keel/BUI-2301', 'mixed');
  const held = join(w.dir, 'held-2301');
  mkdirSync(held);
  writeFileSync(join(held, 'mixed.test.js'), '// held out\n');
  const block = fence(`paths: src/mixed.js, locked/policy.json\nallowEdits: locked/policy.json\nacceptance: mixed-ok\nheldOut: ${held}`);
  const r = w.add('keel/BUI-2301', `# BUI-2301: t\nkind: bug\nsize: S\n\n## Requirements\n\n${block}\n- x\n`);
  assert.equal(r.status, 0, out(r));
  const shipped = w.ship(w.primary);
  assert.equal(shipped.status, 0, out(shipped));
  const [gate] = w.gates();
  assert.equal(gate.fields.kind, 'bug');
  assert.equal(gate.fields.size, 'S');
  assert.equal(gate.fields.paths, 'src/mixed.js, locked/policy.json');
  assert.equal(gate.fields.allowEdits, 'locked/policy.json');
  assert.equal(gate.fields.acceptance, 'mixed-ok');
  assert.deepEqual(gate.heldFiles, ['mixed.test.js'], 'the block heldOut files reach the train');
  assert.doesNotMatch(gate.card, new RegExp(held), 'the member held-out path stays out of the train text');
});

test('REQ-SHIP-21 a train of a header card and a block card unions both scopes', () => {
  const w = blockWorld();
  w.lockedChange('keel/BUI-2302', 'one');
  // The second branch changes only src/two.js, so the two merge cleanly.
  w.change('keel/BUI-2303', { 'src/two.js': 'export const two = 2;\n' });
  assert.equal(w.add('keel/BUI-2303', '# BUI-2303: t\nkind: bug\nsize: S\npaths: src/two.js\n\n## R\n\n- x\n').status, 0);
  const r = w.add(
    'keel/BUI-2302',
    `# BUI-2302: t\nkind: bug\nsize: S\n\n## R\n\n${fence('paths: src/one.js, locked/policy.json\nallowEdits: locked/policy.json')}`,
  );
  assert.equal(r.status, 0, out(r));
  const shipped = w.ship(w.primary);
  assert.equal(shipped.status, 0, out(shipped));
  const [gate] = w.gates();
  assert.deepEqual(gate.refused, []);
  assert.deepEqual(gate.fields.paths.split(', ').sort(), ['locked/policy.json', 'src/one.js', 'src/two.js']);
  assert.equal(gate.fields.allowEdits, 'locked/policy.json');
});

test('REQ-SHIP-21 ship add refuses a field given in both the header and the block, naming the keel block', () => {
  const w = blockWorld();
  const r = w.add('keel/BUI-2304', `# BUI-2304: t\nkind: bug\nsize: S\npaths: a.js\n\n## R\n\n${fence('paths: b.js')}`);
  assert.notEqual(r.status, 0, out(r));
  assert.match(out(r), /header "paths" is given twice \(in the keel block or the header\)/);
});

test('REQ-SHIP-21 ship add refuses a field given twice inside the block', () => {
  const w = blockWorld();
  const r = w.add('keel/BUI-2305', `# BUI-2305: t\nkind: bug\nsize: S\n\n## R\n\n${fence('allowEdits: a.js\nallowEdits: b.js')}`);
  assert.notEqual(r.status, 0, out(r));
  assert.match(out(r), /header "allowEdits" is given twice/);
});

test('REQ-SHIP-21 ship add refuses an unknown key or a malformed line in the block', () => {
  const w = blockWorld();
  const unknown = w.add('keel/BUI-2306', `# BUI-2306: t\nkind: bug\nsize: S\n\n## R\n\n${fence('pathz: a.js')}`);
  assert.notEqual(unknown.status, 0, out(unknown));
  assert.match(out(unknown), /unknown header "pathz" \(in the keel block or the header\)/);
  const yaml = w.add('keel/BUI-2306', `# BUI-2306: t\nkind: bug\nsize: S\n\n## R\n\n${fence('paths:\n  - a.js')}`);
  assert.notEqual(yaml.status, 0, out(yaml));
  assert.match(out(yaml), /malformed line in its keel block: "- a.js" \(a YAML list is not read/);
});

test('REQ-SHIP-21 ship add refuses a bad block kind, acceptance name, or allowEdits marked new, as keel does', () => {
  const w = blockWorld();
  const kind = w.add('keel/BUI-2307', `# BUI-2307: t\n\n## R\n\n${fence('kind: bogus\nsize: S')}`);
  assert.notEqual(kind.status, 0, out(kind));
  assert.match(out(kind), /kind "bogus" is not one of/);
  const name = w.add('keel/BUI-2307', `# BUI-2307: t\nkind: bug\nsize: S\n\n## R\n\n${fence('acceptance: not ok')}`);
  assert.notEqual(name.status, 0, out(name));
  assert.match(out(name), /acceptance name "not ok" must match \[A-Za-z0-9_-\]\+/);
  const marked = w.add('keel/BUI-2307', `# BUI-2307: t\nkind: bug\nsize: S\n\n## R\n\n${fence('allowEdits: a.js (new)')}`);
  assert.notEqual(marked.status, 0, out(marked));
  assert.match(out(marked), /allowEdits lists existing files only/);
  const bracket = w.add('keel/BUI-2307', `# BUI-2307: t\nkind: bug\nsize: S\n\n## R\n\n${fence('paths: [a.js')}`);
  assert.notEqual(bracket.status, 0, out(bracket));
  assert.match(out(bracket), /paths item "\[a\.js" holds a bracket or quote/);
  const empty = w.add('keel/BUI-2307', `# BUI-2307: t\nkind: bug\nsize: S\n\n## R\n\n${fence('paths: (new)')}`);
  assert.notEqual(empty.status, 0, out(empty));
  assert.match(out(empty), /paths item "\(new\)" names no path/);
});

test('REQ-SHIP-21 a JSON-array paths value in the block reaches the train as a path list', () => {
  const w = blockWorld();
  w.lockedChange('keel/BUI-2308', 'arr');
  const r = w.add(
    'keel/BUI-2308',
    `# BUI-2308: t\nkind: bug\nsize: S\n\n## R\n\n${fence('paths: ["src/arr.js", "locked/policy.json"]\nallowEdits: ["locked/policy.json"]')}`,
  );
  assert.equal(r.status, 0, out(r));
  const shipped = w.ship(w.primary);
  assert.equal(shipped.status, 0, out(shipped));
  const [gate] = w.gates();
  assert.equal(gate.fields.paths, 'src/arr.js, locked/policy.json');
  assert.equal(gate.fields.allowEdits, 'locked/policy.json');
  assert.deepEqual(gate.refused, []);
});

// ---- from machine-setup test/held-out.test.js (its scripts/held-out.mjs is mergeHeldOut in src/ship.js) ----

const held = (dir, files) => {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
};

test('REQ-SHIP-9 held-out directories that share a subdirectory merge into one, file by file', () => {
  const dir = tmp('held-');
  const a = held(join(dir, 'a'), { 'test/one.test.js': '1', 'test/unit/x.test.js': 'x' });
  const b = held(join(dir, 'b'), { 'test/two.test.js': '2', 'test/unit/y.test.js': 'y' });
  const dest = join(dir, 'heldout');
  mergeHeldOut([a, b], dest);
  assert.deepEqual(readdirSync(join(dest, 'test')).sort(), ['one.test.js', 'two.test.js', 'unit']);
  assert.deepEqual(readdirSync(join(dest, 'test', 'unit')).sort(), ['x.test.js', 'y.test.js']);
  assert.equal(readFileSync(join(dest, 'test', 'two.test.js'), 'utf8'), '2');
});

test('REQ-SHIP-9 a file in two held-out directories or a missing directory fails and copies nothing', () => {
  const dir = tmp('held-');
  const a = held(join(dir, 'a'), { 'test/one.test.js': '1', 'test/a.test.js': 'a' });
  const b = held(join(dir, 'b'), { 'test/one.test.js': 'other' });
  const dest = join(dir, 'heldout');
  assert.throws(() => mergeHeldOut([a, b], dest), /held-out file test\/one\.test\.js is in two member cards/);
  assert.throws(() => readdirSync(dest), /ENOENT/, 'nothing is copied when the merge is refused');
  assert.throws(() => mergeHeldOut([join(dir, 'gone')], dest), /held-out directory .*gone is missing/);
  assert.throws(() => mergeHeldOut(['relative/dir'], dest), /is missing/);
});

test('REQ-SHIP-9 a symlinked held-out test is refused, never silently dropped', () => {
  const dir = tmp('held-');
  const a = held(join(dir, 'a'), { 'test/one.test.js': '1' });
  const real = held(join(dir, 'real'), { 'two.test.js': '2', 'sub/three.test.js': '3' });
  symlinkSync(join(real, 'two.test.js'), join(a, 'test', 'two.test.js'));
  const dest = join(dir, 'heldout');
  assert.throws(() => mergeHeldOut([a], dest), /test\/two\.test\.js .* is not a regular file/);
  const b = held(join(dir, 'b'), { 'test/four.test.js': '4' });
  symlinkSync(join(real, 'sub'), join(b, 'test', 'linked'));
  assert.throws(() => mergeHeldOut([b], dest), /test\/linked .* is not a regular file/);
  assert.throws(() => readdirSync(dest), /ENOENT/, 'nothing is copied');
});

test('REQ-SHIP-9 a held-out conflict between two queued cards fails the train with its message, before any gate', () => {
  const w = world();
  const dir = tmp('held-');
  const a = held(join(dir, 'a'), { 'test/same.test.js': 'a' });
  const b = held(join(dir, 'b'), { 'test/same.test.js': 'b' });
  for (const [name, heldOut] of [
    ['feat/a', a],
    ['feat/b', b],
  ]) {
    w.branch(name, { [`${name.slice(5)}.txt`]: `${name}\n` });
    const add = w.ship(
      'add',
      w.primary,
      name,
      w.card(name.slice(5), `kind: feature\nsize: S\nheldOut: ${heldOut}`),
      name,
      w.body(name.slice(5), ''),
    );
    assert.equal(add.status, 0, out(add));
  }
  const r = w.ship(w.primary);
  assert.equal(r.status, 1, out(r));
  assert.match(r.stderr, /^ship: held-out file test\/same\.test\.js is in two member cards; rename one$/m);
  assert.deepEqual(w.gates(), []);
});

// ---- keel ship and keel chain (BUI-2602) ----

test('REQ-SHIP-24 keel ship takes ship arguments as given, with the same output and exit status', () => {
  const w = world();
  const none = spawnSync(process.execPath, [KEEL, 'ship'], { cwd: w.dir, env: w.env, encoding: 'utf8' });
  assert.equal(none.status, 2, out(none));
  assert.match(none.stdout, /^usage: keel ship <repo-dir> \[<branch>\.\.\.\]$/m);
  // keel's own --help is not taken: the option belongs to ship.
  const help = w.ship('--help');
  assert.equal(help.status, 0, out(help));
  assert.match(help.stdout, /^ {7}keel ship add <repo-dir> <branch> <card\.md> <pr-title> <body\.md>$/m);
  assert.doesNotMatch(help.stdout, /quality gate/);
  const short = w.ship('add', w.primary, 'feat/a');
  assert.equal(short.status, 2, out(short));
  assert.match(short.stderr, /^ship: usage: keel ship/m);
  const missing = w.ship(join(w.dir, 'nope'));
  assert.equal(missing.status, 2, out(missing));
  assert.match(missing.stderr, /^ship: no such directory: /m);
  assert.equal(w.ship('status').stdout, 'ship: no queues\n');
  // A keel option before ship would be keel's, not ship's: a usage error that says to put ship first, and no train.
  const late = spawnSync(process.execPath, [KEEL, '--repo', w.primary, 'ship', w.primary], { cwd: w.dir, env: w.env, encoding: 'utf8' });
  assert.equal(late.status, 2, out(late));
  assert.match(late.stderr, /^keel: ship takes no keel options: run keel ship <repo-dir> \[<branch>\.\.\.\] with ship first$/m);
  assert.equal(existsSync(join(w.dir, 'calls.log')), false, 'a train ran');
});

test('REQ-SHIP-24 keel ship keeps its state in ~/.local/state/keel/ship unless SHIP_STATE_DIR is set', () => {
  const w = world();
  w.branch('feat/a', { 'a.txt': 'a\n' });
  const env = { ...w.env };
  delete env.SHIP_STATE_DIR;
  const add = spawnSync(
    process.execPath,
    [KEEL, 'ship', 'add', w.primary, 'feat/a', w.card('a', 'kind: feature\nsize: S'), 'feat: a', w.body('a', 'A\n')],
    {
      cwd: w.dir,
      env,
      encoding: 'utf8',
    },
  );
  assert.equal(add.status, 0, out(add));
  assert.equal(add.stdout, 'ship: queued feat/a for app\n');
  const queue = join(w.dir, '.local', 'state', 'keel', 'ship', 'app', 'queue');
  assert.deepEqual(readdirSync(queue).sort(), ['feat%2Fa.body.md', 'feat%2Fa.card.md', 'feat%2Fa.json']);
  assert.equal(existsSync(join(w.dir, 'state')), false, 'wrote to SHIP_STATE_DIR while it was unset');
  const status = spawnSync(process.execPath, [KEEL, 'ship', 'status'], { cwd: w.dir, env, encoding: 'utf8' });
  assert.equal(status.status, 0, out(status));
  assert.equal(status.stdout, 'app\n  queue: feat/a\n');
});

test('REQ-SHIP-25 keel chain with --ship and no ship on PATH still ships the built branch with keel ship', () => {
  const w = world();
  w.branch('keel/BUI-7', { 'b.txt': 'b\n' }, { msg: 'fix(BUI-7): b' });
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const PATH = [join(w.dir, 'bin'), dirname(process.execPath), dirname(git), '/usr/bin', '/bin'].join(':');
  const env = { ...w.env, PATH, KEEL_STATE_DIR: join(w.dir, 'keel-state'), KEEL_MEMORY_LINE: '1' };
  assert.notEqual(spawnSync('sh', ['-c', 'command -v ship'], { env }).status, 0, 'a ship is on the test PATH');
  // A chain that built BUI-7 and was stopped before its ship (REQ-CHAIN-6): the next chain ships it at its --ship step.
  const chainDir = join(env.KEEL_STATE_DIR, 'chain');
  mkdirSync(chainDir, { recursive: true });
  const saved = {
    repo: w.primary,
    steps: [{ id: 'BUI-7' }, { ship: true }],
    built: ['BUI-7'],
    failed: [],
    reasons: {},
    remaining: [],
    pending: ['BUI-7'],
    done: false,
  };
  writeFileSync(join(chainDir, 'app.json'), JSON.stringify(saved));
  const r = spawnSync(process.execPath, [KEEL, 'chain', w.primary, 'BUI-7', '--ship'], { cwd: w.dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, out(r));
  assert.match(r.stderr, /^keel: chain: ship keel\/BUI-7$/m);
  assert.match(r.stderr, /^ship: MERGED keel\/BUI-7 via https:\/\/github\.com\/o\/app\/pull\/\d+$/m);
  const gates = w.gates();
  assert.equal(gates.length, 1);
  assert.equal(gates[0].status, true);
  const [pr] = w.gh().prs;
  assert.equal(pr.state, 'MERGED');
  assert.match(pr.body, /^Closes BUI-7$/m);
  assert.equal(w.g(w.primary, 'show', 'origin/main:b.txt'), 'b');
  assert.deepEqual(JSON.parse(readFileSync(join(chainDir, 'app.json'), 'utf8')).pending, []);
});
