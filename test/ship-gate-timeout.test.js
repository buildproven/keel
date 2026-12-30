// REQ-SHIP-38: a train gate that ran out of time (`command-timeout`) is not a test failure, so `keel ship` gates the same
// train once more instead of blaming a branch, and stops BLOCKED when it times out again (BUI-2905).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tmp } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEEL = join(ROOT, 'bin', 'keel.js');

/**
 * A repo with a bare origin, the queued branches `branches` (each adds `<name>.txt`), and fake `keel` and `gh` on PATH.
 * The fake keel answers each gate with the next entry of `outcomes`: `timeout` (FAIL test, rule command-timeout),
 * `fail` (FAIL test, rule test-failed) or `pass`; past the end it passes. The fake gh merges by pushing the head to main.
 */
function world(branches, outcomes) {
  const dir = tmp('ship-timeout-');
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
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  mkdirSync(join(dir, 'work'));
  execFileSync('git', ['clone', '-q', remote, primary], { env });
  writeFileSync(join(primary, 'README.md'), 'base\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  writeFileSync(join(dir, 'outcomes.json'), JSON.stringify(outcomes));
  writeFileSync(join(dir, 'gh.json'), JSON.stringify({ prs: [] }));
  const fake = (name, body) => {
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
  fake(
    'keel',
    `const repo = opt('--repo');
const files = execFileSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8' }).trim().split('\\n');
const queue = JSON.parse(fs.readFileSync(dir + '/outcomes.json', 'utf8'));
const outcome = queue.shift() ?? 'pass';
fs.writeFileSync(dir + '/outcomes.json', JSON.stringify(queue));
fs.appendFileSync(dir + '/gates.log', JSON.stringify({ files, outcome, status: a.includes('--status') }) + '\\n');
console.log('keel: PASS checks');
if (outcome === 'timeout') { console.log('keel: FAIL test [{"rule":"command-timeout","detail":"test ran past its 900 s limit of awake time and was stopped; not a test failure"}]'); process.exit(1); }
if (outcome === 'fail') { console.log('keel: FAIL test [{"rule":"test-failed"}]'); process.exit(1); }
console.log('keel: PASS test');`,
  );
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
if (a[0] === 'pr' && a[1] === 'view') { console.log('CLEAN'); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'checks') process.exit(0);
if (a[0] === 'pr' && a[1] === 'merge') {
  const pr = find(a[2]);
  execFileSync('git', ['push', '-q', 'origin', opt('--match-head-commit') + ':refs/heads/' + pr.base]);
  pr.state = 'MERGED'; save(); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'close') { const pr = find(a[2]); pr.state = 'CLOSED'; save(); process.exit(0); }
process.exit(1);`,
  );
  const ship = (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' });
  for (const name of branches) {
    g(primary, 'checkout', '-q', '-b', name, 'origin/main');
    writeFileSync(join(primary, `${name.replace('/', '-')}.txt`), `${name}\n`);
    g(primary, 'add', '-A');
    g(primary, 'commit', '-q', '-m', `feat: ${name}`);
    g(primary, 'push', '-q', 'origin', name);
    g(primary, 'checkout', '-q', 'main');
    const card = join(dir, `${name.replace('/', '-')}.md`);
    writeFileSync(card, `# ${name}\n\nkind: feature\nsize: S\n\n## Requirements\n\n- do ${name}\n`);
    const bodyFile = join(dir, `${name.replace('/', '-')}.body.md`);
    writeFileSync(bodyFile, '');
    const r = ship('add', primary, name, card, `feat: ${name}`, bodyFile);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  const stateDir = join(dir, 'state', 'app');
  const lines = (file) =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : [];
  return {
    ship: () => ship(primary),
    gates: () => lines(join(dir, 'gates.log')),
    results: () => lines(join(stateDir, 'results.jsonl')),
    failed: () => (existsSync(join(stateDir, 'failed.json')) ? JSON.parse(readFileSync(join(stateDir, 'failed.json'), 'utf8')) : {}),
    queue: () =>
      existsSync(join(stateDir, 'queue'))
        ? readdirSync(join(stateDir, 'queue'))
            .filter((f) => f.endsWith('.json'))
            .map((f) => JSON.parse(readFileSync(join(stateDir, 'queue', f), 'utf8')).branch)
            .sort()
        : [],
    remoteHeads: () => g(primary, 'ls-remote', '--heads', 'origin'),
    mainFiles: () => g(primary, 'ls-tree', '--name-only', 'origin/main').split('\n'),
    fetch: () => g(primary, 'fetch', '-q', 'origin'),
  };
}

const out = (r) => `${r.stdout}${r.stderr}`;

test('REQ-SHIP-38 a gate that times out once and then passes merges the train', () => {
  const w = world(['feat/a'], ['timeout', 'pass']);
  const r = w.ship();
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /stage test ran out of time \(command-timeout\), not a test failure; gating the train again/);
  assert.deepEqual(
    w.gates().map((x) => [x.outcome, x.status]),
    [
      ['timeout', true],
      ['pass', true],
    ],
  );
  assert.doesNotMatch(out(r), /bisect/);
  assert.match(out(r), /MERGED feat\/a/);
  assert.deepEqual(w.failed(), {});
  assert.deepEqual(w.queue(), []);
  w.fetch();
  assert.ok(w.mainFiles().includes('feat-a.txt'));
  assert.deepEqual(
    w.results().map((x) => x.outcome),
    ['merged'],
  );
});

test('REQ-SHIP-38 a gate that times out twice ends BLOCKED with the member queued and no failed.json entry', () => {
  const w = world(['feat/a', 'feat/b'], ['timeout', 'timeout']);
  const r = w.ship();
  assert.equal(r.status, 1, out(r));
  assert.equal(w.gates().length, 2, 'no bisect gate runs');
  assert.doesNotMatch(out(r), /bisect|culprit|FAILED/);
  assert.match(out(r), /BLOCKED .*stage test ran out of time twice \(command-timeout\)/);
  assert.deepEqual(w.failed(), {});
  assert.deepEqual(w.queue(), ['feat/a', 'feat/b']);
  const [row] = w.results();
  assert.equal(row.outcome, 'blocked');
  assert.equal(row.stage, 'test');
  assert.equal(w.results().length, 1);
  assert.doesNotMatch(w.remoteHeads(), /refs\/heads\/train\//, 'the train branch it pushed is deleted');
});

test('REQ-SHIP-38 a timeout followed by a failing test bisects and names the culprit', () => {
  // Train [a, b]: timeout, then test-failed; bisect gates [a] alone: pass, so b is the culprit; the next train [a] passes.
  const w = world(['feat/a', 'feat/b'], ['timeout', 'fail', 'pass', 'pass']);
  const r = w.ship();
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /gating the train again/);
  assert.match(out(r), /culprit feat\/b: fails at stage test\b/);
  assert.equal(w.failed()['feat/b'].stage, 'test');
  assert.deepEqual(
    w.gates().map((x) => x.outcome),
    ['timeout', 'fail', 'pass', 'pass'],
  );
  assert.deepEqual(
    w.results().map((x) => x.outcome),
    ['failed', 'merged'],
  );
  assert.match(out(r), /MERGED feat\/a/);
});
