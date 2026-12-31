// REQ-SHIP-44: while the repo's newest main nightly (REQ-SUITE-1) is red and names the issue it filed (REQ-SUITE-2),
// `keel ship` merges nothing on top of it but that issue's own branch, unless --red-main says to (BUI-2705).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tmp } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEEL = join(ROOT, 'bin', 'keel.js');
const RED = 'a'.repeat(40);
const HELD = `keel ship: held: main red since ${RED.slice(0, 7)} (T-9): merge the fix first, or pass --red-main to ship anyway`;

/**
 * A repo with a bare origin, the queued branches `branches` (each adds a file), fake `keel` (every gate passes) and `gh`
 * (a merge pushes the head to main) on PATH, and a Keel state dir whose `nightly.jsonl` holds `nights` for this repo.
 */
function world(branches, nights) {
  const dir = tmp('ship-red-main-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const gitconfig = join(dir, 'gitconfig');
  writeFileSync(gitconfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const keelState = join(dir, 'keel-state');
  mkdirSync(keelState);
  const env = {
    ...process.env,
    HOME: dir,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    KEEL_STATE_DIR: keelState,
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
  writeFileSync(
    join(keelState, 'nightly.jsonl'),
    nights
      .map((n) => `${JSON.stringify({ repo: primary, branch: 'main', ms: 1000, files: [], at: '2026-12-30T03:00:00Z', ...n })}\n`)
      .join(''),
  );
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
    `const files = execFileSync('git', ['ls-files'], { cwd: opt('--repo'), encoding: 'utf8' }).trim().split('\\n');
fs.appendFileSync(dir + '/gates.log', JSON.stringify({ files }) + '\\n');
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
  const queueDir = join(dir, 'state', 'app', 'queue');
  return {
    primary,
    ship: (...args) => ship(...args, primary),
    shipNamed: (...named) => ship(primary, ...named),
    gates: () => (existsSync(join(dir, 'gates.log')) ? readFileSync(join(dir, 'gates.log'), 'utf8').trim().split('\n') : []),
    queue: () =>
      existsSync(queueDir)
        ? readdirSync(queueDir)
            .filter((f) => f.endsWith('.json'))
            .map((f) => JSON.parse(readFileSync(join(queueDir, f), 'utf8')).branch)
            .sort()
        : [],
    results: () =>
      existsSync(join(dir, 'state', 'app', 'results.jsonl'))
        ? readFileSync(join(dir, 'state', 'app', 'results.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [],
  };
}

const out = (r) => `${r.stdout}${r.stderr}`;
const redNight = { sha: RED, pass: false, files: ['test/a.test.js'], issue: 'T-9' };

test('REQ-SHIP-44 a red main nightly stops a train of two branches with exit 4 and the held line', () => {
  const w = world(['keel/T-8', 'keel/T-9'], [redNight]);
  const r = w.ship();
  assert.equal(r.status, 4, out(r));
  assert.ok(r.stderr.split('\n').includes(HELD), r.stderr);
  assert.deepEqual(w.gates(), [], 'no gate ran');
  assert.deepEqual(w.queue(), ['keel/T-8', 'keel/T-9'], 'both stay queued');
  assert.deepEqual(w.results(), []);
  // The lock is released: a second ship is held again, never busy.
  assert.equal(w.ship().status, 4);
});

test('REQ-SHIP-44 a train of only keel/T-9, the fix issue, ships while main is red', () => {
  const w = world(['keel/T-9'], [redNight]);
  const r = w.ship();
  assert.equal(r.status, 0, out(r));
  assert.doesNotMatch(out(r), /held/);
  assert.match(out(r), /MERGED keel\/T-9/);
  assert.equal(w.gates().length, 1);
});

test('REQ-SHIP-44 naming only keel/T-9 ships it while other branches wait in the queue', () => {
  const w = world(['keel/T-8', 'keel/T-9'], [redNight]);
  const r = w.shipNamed('keel/T-9');
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /MERGED keel\/T-9/);
  assert.deepEqual(w.queue(), ['keel/T-8']);
});

test('REQ-SHIP-44 --red-main ships the train anyway and logs it in the train line', () => {
  const w = world(['keel/T-8', 'keel/T-9'], [redNight]);
  const r = w.ship('--red-main');
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout, /^ship: gate \S+: keel gate .*\(2 branches; --red-main: main red since aaaaaaa \(T-9\)\)$/m);
  assert.match(out(r), /MERGED keel\/T-8, keel\/T-9/);
  assert.deepEqual(w.results().at(-1).redMain, { sha: RED, issue: 'T-9' });
});

test('REQ-SHIP-44 a newer green night, or a flaky one, holds nothing', () => {
  for (const nights of [[redNight, { sha: 'b'.repeat(40), pass: true }], [{ ...redNight, files: [], flaky: ['test/a.test.js'] }]]) {
    const w = world(['keel/T-8', 'keel/T-9'], nights);
    const r = w.ship();
    assert.equal(r.status, 0, out(r));
    assert.doesNotMatch(out(r), /held|--red-main/);
  }
});

test('REQ-SHIP-44 --red-main with no repo is a usage error', () => {
  const r = spawnSync(process.execPath, [KEEL, 'ship', '--red-main'], { cwd: tmp('ship-red-main-cwd-'), encoding: 'utf8' });
  assert.equal(r.status, 2, out(r));
  assert.match(r.stderr, /usage: keel ship/);
});
