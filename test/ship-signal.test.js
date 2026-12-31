// REQ-SHIP-42: `keel ship` stops when it gets SIGTERM, SIGINT or SIGHUP while a gate runs: it passes the signal to the gate,
// starts no further gate, releases the repo lock and keeps its members queued (BUI-2920).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { tmp } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEEL = join(ROOT, 'bin', 'keel.js');

/**
 * A repo with a bare origin, the queued branches `feat/a` and `feat/b`, and fake `keel` and `gh` on PATH. The fake keel
 * logs each gate start to `gates.log`; with `gatePass` it passes at once, else it waits `WAIT_MS` and fails at stage
 * `test`: a ship that did not stop would go on to bisect, which starts a second gate. The fake gh opens a train PR, logs
 * `checks` to `gh.log` and waits `WAIT_MS` in `pr checks --watch`, and with `slowList` logs `list` and sleeps in its
 * first `pr list` (a sync step of ship).
 */
const WAIT_MS = 4000;
function world({ gatePass = false, slowList = false } = {}) {
  const dir = tmp('ship-signal-');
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
  const fake = (name, body) => {
    writeFileSync(
      join(bin, name),
      `#!/usr/bin/env node
const fs = require('fs');
const dir = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
${body}
`,
    );
    chmodSync(join(bin, name), 0o755);
  };
  fake(
    'keel',
    `fs.appendFileSync(dir + '/gates.log', JSON.stringify({ pid: process.pid, args: a }) + '\\n');
if (${gatePass}) console.log('keel: PASS test');
else setTimeout(() => { console.log('keel: FAIL test [{"rule":"test-failed"}]'); process.exitCode = 1; }, ${WAIT_MS});`,
  );
  fake(
    'gh',
    `const say = (line) => fs.appendFileSync(dir + '/gh.log', line + '\\n');
if (a[0] === 'pr' && a[1] === 'list') {
  if (${slowList} && !fs.existsSync(dir + '/gh.log')) { say('list'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); }
  console.log('[]'); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'create') { console.log('https://github.com/o/app/pull/7'); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'checks') { say('checks ' + process.pid); setTimeout(() => {}, ${WAIT_MS}); }
else process.exit(1);`,
  );
  for (const name of ['feat/a', 'feat/b']) {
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
    execFileSync(process.execPath, [KEEL, 'ship', 'add', primary, name, card, `feat: ${name}`, bodyFile], { cwd: dir, env });
  }
  const stateDir = join(dir, 'state', 'app');
  const gatesLog = join(dir, 'gates.log');
  const ghLog = join(dir, 'gh.log');
  return {
    gh: () => (existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : []),
    env,
    primary,
    dir,
    stateDir,
    gates: () =>
      existsSync(gatesLog)
        ? readFileSync(gatesLog, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [],
    queue: () =>
      readdirSync(join(stateDir, 'queue'))
        .filter((f) => f.endsWith('.json'))
        .map((f) => JSON.parse(readFileSync(join(stateDir, 'queue', f), 'utf8')).branch)
        .sort(),
  };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: the process is gone (the only error a test-owned pid gives here)
    return false;
  }
};

/**
 * Start `keel ship` on the world's repo, send `signal` to the ship process only once `ready()` is true, and wait for it
 * to end. The default `ready` is: its first gate runs.
 */
async function shipAndSignal(w, signal, ready = () => w.gates().length > 0) {
  const child = spawn(process.execPath, [KEEL, 'ship', w.primary], { cwd: w.dir, env: w.env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const closed = new Promise((res) => child.on('close', (code, sig) => res({ code, sig })));
  while (!ready()) {
    if (child.exitCode !== null) break;
    await wait(25);
  }
  assert.ok(ready(), `ship got to the point to signal:\n${out}`);
  const sentAt = Date.now();
  process.kill(child.pid, signal);
  const { code, sig } = await closed;
  return { code, sig, out, ms: Date.now() - sentAt };
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`REQ-SHIP-42 ${signal} while the first gate runs stops ship with exit 130, no second gate, no lock, both members queued`, async () => {
    const w = world();
    const r = await shipAndSignal(w, signal);
    assert.equal(r.sig, null, `ship ends by its own exit code, not killed by the signal:\n${r.out}`);
    assert.equal(r.code, 130, r.out);
    assert.ok(r.ms < 30_000, `ship ended ${r.ms} ms after the signal`);
    assert.equal(w.gates().length, 1, `no second gate starts:\n${r.out}`);
    assert.equal(alive(w.gates()[0].pid), false, 'the gate got the signal and ended');
    assert.equal(existsSync(join(w.stateDir, 'lock')), false, 'the repo lock is released');
    assert.equal(existsSync(join(w.stateDir, 'current.json')), false, 'the state file is dropped');
    assert.deepEqual(w.queue(), ['feat/a', 'feat/b']);
    assert.match(r.out, new RegExp(`ship: stopped by ${signal}`));
    assert.doesNotMatch(r.out, /bisect|culprit/);
  });
}

test('REQ-SHIP-42 SIGTERM while the train PR waits for its checks keeps the recorded head and the PR open (REQ-SHIP-12)', async () => {
  const w = world({ gatePass: true });
  const r = await shipAndSignal(w, 'SIGTERM', () => w.gh().some((l) => l.startsWith('checks')));
  assert.equal(r.code, 130, r.out);
  const watcher = Number(
    w
      .gh()
      .find((l) => l.startsWith('checks'))
      .split(' ')[1],
  );
  assert.equal(alive(watcher), false, 'gh pr checks --watch got the signal and ended');
  assert.equal(w.gh().filter((l) => l.startsWith('checks')).length, 1, 'no second watch starts');
  const current = JSON.parse(readFileSync(join(w.stateDir, 'current.json'), 'utf8'));
  assert.equal(current.step, 'checks');
  assert.equal(current.pr, 'https://github.com/o/app/pull/7');
  assert.match(current.head, /^[0-9a-f]{40}$/);
  assert.equal(existsSync(join(w.stateDir, 'lock')), false, 'the repo lock is released');
  assert.equal(existsSync(join(w.stateDir, 'results.jsonl')), false, 'a stopped train writes no result row');
  assert.deepEqual(w.queue(), ['feat/a', 'feat/b']);
});

test('REQ-SHIP-42 a signal during a sync step before the first gate stops ship before any gate starts', async () => {
  const w = world({ slowList: true });
  const r = await shipAndSignal(w, 'SIGTERM', () => w.gh().includes('list'));
  assert.equal(r.code, 130, r.out);
  assert.equal(w.gates().length, 0, `no gate starts:\n${r.out}`);
  const heads = execFileSync('git', ['ls-remote', '--heads', 'origin'], { cwd: w.primary, env: w.env, encoding: 'utf8' });
  assert.doesNotMatch(heads, /refs\/heads\/train\//, 'no train branch is pushed');
  assert.equal(existsSync(join(w.stateDir, 'lock')), false, 'the repo lock is released');
  assert.equal(existsSync(join(w.stateDir, 'current.json')), false, 'the state file is dropped');
  assert.deepEqual(w.queue(), ['feat/a', 'feat/b']);
});
