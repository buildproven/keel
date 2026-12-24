// REQ-SHIP-35, REQ-SHIP-36: a one-member train reuses its head's passed `keel/gate` instead of gating the same tree again (BUI-2492).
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
 * A repo with a bare origin, the queued branches `branches` (each adds `<name>.txt` on origin/main), and fake `keel`
 * (passes) and `gh` on PATH. `gh api …/commits/<sha>/status` answers the `keel/gate` state `gateState` gives for the
 * branch whose head is `<sha>` ('' for none), or fails when `gateState` gives null. With `behind`, main moves on after
 * the branches were made, so no head contains origin/main.
 */
function world({ branches = ['feat/a'], gateState = () => 'success', behind = false } = {}) {
  const dir = tmp('ship-one-');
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
  const heads = {};
  for (const branch of branches) {
    const name = branch.split('/').pop();
    g(primary, 'checkout', '-q', '-b', branch, 'origin/main');
    writeFileSync(join(primary, `${name}.txt`), `${name}\n`);
    g(primary, 'add', '-A');
    g(primary, 'commit', '-q', '-m', `feat: ${name}`);
    g(primary, 'push', '-q', 'origin', branch);
    heads[g(primary, 'rev-parse', 'HEAD')] = gateState(branch);
  }
  g(primary, 'checkout', '-q', 'main');
  if (behind) {
    writeFileSync(join(primary, 'later.txt'), 'later\n');
    g(primary, 'add', '-A');
    g(primary, 'commit', '-q', '-m', 'chore: later');
    g(primary, 'push', '-q', 'origin', 'HEAD:main');
  }
  writeFileSync(join(dir, 'gh.json'), JSON.stringify({ prs: [], heads }));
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
if (a[0] === 'api') {
  const sha = /commits\\/([0-9a-f]{40})\\/status$/.exec(a[1])?.[1];
  const s = sha ? state.heads[sha] : undefined;
  if (s === null || s === undefined) { console.error('gh: HTTP 500'); process.exit(1); }
  if (s) console.log(s);
  process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(state.prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + state.prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  state.prs.push({ number, url, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: '', state: 'OPEN' });
  save(); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'checks') process.exit(0);
if (a[0] === 'pr' && a[1] === 'view') { console.log('CLEAN'); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'merge') process.exit(0);
process.exit(1);`,
  );
  const ship = (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' });
  for (const branch of branches) {
    const name = branch.split('/').pop();
    const card = join(dir, `${name}.md`);
    writeFileSync(card, `# ${name}\n\nkind: feature\nsize: S\n\n## Requirements\n\n- do ${name}\n`);
    const bodyFile = join(dir, `${name}.body.md`);
    writeFileSync(bodyFile, '');
    assert.equal(ship('add', primary, branch, card, `feat: ${name}`, bodyFile).status, 0);
  }
  const calls = () =>
    existsSync(join(dir, 'calls.log'))
      ? readFileSync(join(dir, 'calls.log'), 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : [];
  const results = () =>
    readFileSync(join(dir, 'state', 'app', 'results.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
  const gh = () => JSON.parse(readFileSync(join(dir, 'gh.json'), 'utf8'));
  return { primary, g, ship, calls, results, gh };
}

const out = (r) => `${r.stdout}${r.stderr}`;
const gates = (w) => w.calls().filter((c) => c.cmd === 'keel' && c.args[0] === 'gate').length;

test('REQ-SHIP-35 a one-member train with a keel/gate success on a head that contains the base runs no keel gate', () => {
  const w = world();
  const head = w.g(w.primary, 'rev-parse', 'origin/feat/a');
  const r = w.ship(w.primary);
  assert.equal(r.status, 0, out(r));
  assert.equal(gates(w), 0, 'no keel gate call');
  const train = w.gh().prs.find((p) => p.headRefName.startsWith('train/'));
  const id = train.headRefName.slice('train/'.length);
  assert.match(r.stdout, new RegExp(`^ship: gate ${id}: reused keel/gate on ${head}$`, 'm'));
  // The train branch is the head that carries the status, so a base that requires keel/gate lets the train PR merge.
  assert.equal(w.g(w.primary, 'rev-parse', `refs/remotes/origin/${train.headRefName}`), head);
  const merge = w.calls().find((c) => c.cmd === 'gh' && c.args[1] === 'merge');
  assert.deepEqual(merge.args, ['pr', 'merge', train.url, '--squash', '--match-head-commit', head]);
  const last = w.results().at(-1);
  assert.equal(last.outcome, 'merged');
  assert.equal(last.sha, head);
});

for (const [label, opts] of [
  ['a head behind the base', { behind: true }],
  ['a head with no keel/gate status', { gateState: () => '' }],
  ['a head whose keel/gate failed', { gateState: () => 'failure' }],
  [
    'a head whose statuses GitHub cannot give',
    { gateState: () => null, says: /cannot read the keel\/gate status of [0-9a-f]{40} \(exit 1\): gh: HTTP 500; gating the train/ },
  ],
  ['a train of two members, each with a keel/gate success', { branches: ['feat/a', 'feat/b'] }],
]) {
  test(`REQ-SHIP-36 a head behind the base, or with no keel/gate status: ${label} runs keel gate`, () => {
    const w = world(opts);
    const r = w.ship(w.primary);
    assert.equal(r.status, 0, out(r));
    assert.equal(gates(w), 1, 'one keel gate on the train tip');
    assert.doesNotMatch(r.stdout, /reused keel\/gate/);
    if (opts.says) assert.match(r.stdout, opts.says);
    const train = w.gh().prs.find((p) => p.headRefName.startsWith('train/'));
    const tip = w.g(w.primary, 'rev-parse', `refs/remotes/origin/${train.headRefName}`);
    assert.equal(w.g(w.primary, 'rev-list', '--count', '--merges', `origin/main..${tip}`), String(opts.branches?.length ?? 1));
    assert.equal(w.results().at(-1).outcome, 'merged');
  });
}
