// REQ-SHIP-37: a pre-push hook that runs a suite does so in a gate slot, and a refused push keeps its output.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tmp } from './helpers.js';

const KEEL = join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'keel.js');

/** A repo with a bare origin and a queued branch; `hook` is the body of its pre-push hook. The fake gate always fails. */
function world(hook) {
  const dir = tmp('ship-push-');
  const bin = join(dir, 'bin');
  const hooks = join(dir, 'hooks');
  mkdirSync(bin);
  const gitconfig = join(dir, 'gitconfig');
  writeFileSync(gitconfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const state = join(dir, 'keel-state');
  const env = {
    ...process.env,
    HOME: dir,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    KEEL_STATE_DIR: state,
    SHIP_STATE_DIR: join(dir, 'state'),
    SHIP_TMPDIR: dir,
    SHIP_POLL_MS: '0',
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const g = (...args) => execFileSync('git', args, { cwd: primary, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  mkdirSync(join(dir, 'work'));
  execFileSync('git', ['clone', '-q', remote, primary], { env });
  writeFileSync(join(primary, 'a.txt'), 'base\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'chore: base');
  g('push', '-q', 'origin', 'HEAD:main');
  g('remote', 'set-head', 'origin', '--auto');
  g('checkout', '-q', '-b', 'feat/a', 'origin/main');
  writeFileSync(join(primary, 'a.txt'), 'a\n');
  g('commit', '-qam', 'feat: a');
  g('push', '-q', 'origin', 'feat/a');
  g('checkout', '-q', 'main');
  const script = (path, body) => {
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  script(join(bin, 'gh'), 'echo "[]"');
  script(join(bin, 'keel'), `ls "${state}/locks" > "${dir}/at-gate" 2>/dev/null; echo "keel: FAIL test"; exit 1`);
  if (hook) {
    mkdirSync(hooks);
    script(join(hooks, 'pre-push'), hook.replaceAll('$DIR', dir));
    g('config', 'core.hooksPath', hooks);
  }
  const card = join(dir, 'a.md');
  writeFileSync(card, '# a\n\nkind: feature\nsize: S\n\n## Requirements\n\n- do a\n');
  writeFileSync(join(dir, 'a.body.md'), '');
  const ship = (...args) => {
    const r = spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  assert.equal(ship('add', primary, 'feat/a', card, 'feat: a', join(dir, 'a.body.md')).status, 0);
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null);
  return { dir, ship: () => ship(primary), read };
}

test('REQ-SHIP-37 the pre-push hook of the train branch runs in a gate slot, released before the gate', () => {
  const w = world('ls "$KEEL_STATE_DIR/locks" >> "$DIR/at-push"');
  const r = w.ship();
  assert.match(w.read('at-push'), /^slot-0$/m, r.out);
  assert.doesNotMatch(w.read('at-gate'), /^slot-/m, 'the gate can take the slot');
});

test('REQ-SHIP-37 without a pre-push hook the push takes no slot', () => {
  const w = world(null);
  const r = w.ship();
  assert.match(r.out, /FAIL test/, 'the train was pushed and gated');
  assert.equal(existsSync(join(w.dir, 'keel-state', 'locks')), false);
});

test('REQ-SHIP-37 a push the hook refuses stops ship and keeps the whole output in a named file', () => {
  const w = world('echo "FAIL tests/first.test.js" >&2; for i in 1 2 3 4 5 6 7 8 9; do echo "line $i" >&2; done; exit 1');
  const r = w.ship();
  assert.equal(r.status, 1, r.out);
  const file = /whole output in (\S+\.log):/.exec(r.out)?.[1];
  assert.ok(file, r.out);
  assert.match(readFileSync(file, 'utf8'), /FAIL tests\/first\.test\.js/);
  assert.equal(w.read('at-gate'), null, 'no gate ran');
});
