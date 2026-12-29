// REQ-SHIP-30, REQ-SHIP-31, REQ-SHIP-35: a file that keel.json `generated` builds is rebuilt on the train, not a reason to skip (BUI-2624).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { tmp } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEEL = join(ROOT, 'bin', 'keel.js');

// out.txt is built from the parts/ files: each branch adds a part and rebuilds it, so two branches always conflict there.
const GEN = `const fs = require('fs');
const parts = fs.existsSync('parts') ? fs.readdirSync('parts').sort() : [];
fs.writeFileSync('out.txt', parts.map((p) => fs.readFileSync('parts/' + p, 'utf8')).join(''));
`;

/** A repo with a bare origin whose keel.json is a full valid config with `generated`; fake `keel` (passes) and `gh` on PATH. */
function world(generated, extraEnv = {}, install) {
  const dir = tmp('ship-gen-');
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
    ...extraEnv,
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  mkdirSync(join(dir, 'work'));
  execFileSync('git', ['clone', '-q', remote, primary], { env });
  const keelJson = { checks: { test: 'node --test' }, testCommand: 'node --test', generated, install };
  writeFileSync(join(primary, '.gitignore'), 'node_modules\n');
  writeFileSync(join(primary, 'keel.json'), `${JSON.stringify(keelJson, null, 2)}\n`);
  writeFileSync(join(primary, 'gen.js'), GEN);
  // Writes what it sees of DEMO_ACCESS_KEY into out.txt, to show the rebuild runs without secret-looking variables.
  writeFileSync(join(primary, 'env.js'), "require('fs').writeFileSync('out.txt', process.env.DEMO_ACCESS_KEY ?? 'unset');\n");
  writeFileSync(join(primary, 'fail.js'), "console.error('bundle failed');\nprocess.exitCode = 1;\n");
  writeFileSync(join(primary, 'out.txt'), '');
  writeFileSync(join(primary, 'a.txt'), 'base\n');
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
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
    `const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: opt('--repo'), encoding: 'utf8' }).trim();
fs.appendFileSync(dir + '/gates.log', head + '\\n');
console.log('PASS tests');`,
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
if (a[0] === 'pr' && a[1] === 'close') { find(a[2]).state = 'CLOSED'; save(); process.exit(0); }
process.exit(1);`,
  );
  return {
    dir,
    primary,
    g,
    ship: () => spawnSync(process.execPath, [KEEL, 'ship', primary], { cwd: dir, env, encoding: 'utf8' }),
    /** A branch off main that adds parts/<part>, rebuilds out.txt with gen.js, and has an open PR. */
    branch(name, number, part, extra = {}, { gen = true } = {}) {
      g(primary, 'checkout', '-q', '-b', name, 'origin/main');
      mkdirSync(join(primary, 'parts'), { recursive: true });
      writeFileSync(join(primary, 'parts', part), `${part}\n`);
      for (const [p, c] of Object.entries(extra))
        if (c === null) rmSync(join(primary, p));
        else writeFileSync(join(primary, p), c);
      if (gen) execFileSync(process.execPath, ['gen.js'], { cwd: primary, env });
      g(primary, 'add', '-A');
      g(primary, 'commit', '-q', '-m', `feat: ${name}`);
      g(primary, 'push', '-q', 'origin', name);
      g(primary, 'checkout', '-q', 'main');
      const state = JSON.parse(readFileSync(join(dir, 'gh.json'), 'utf8'));
      state.prs.push({
        number,
        url: `https://github.com/o/app/pull/${number}`,
        headRefName: name,
        base: 'main',
        title: name,
        body: '',
        state: 'OPEN',
      });
      writeFileSync(join(dir, 'gh.json'), JSON.stringify(state));
    },
    /** The files of origin/main in a fresh clone, with gen.js run there for the expected out.txt. */
    result() {
      const clone = join(tmp('ship-gen-out-'), 'c');
      execFileSync('git', ['clone', '-q', remote, clone], { env });
      const merged = readFileSync(join(clone, 'out.txt'), 'utf8');
      execFileSync(process.execPath, ['gen.js'], { cwd: clone, env });
      return { merged, expected: readFileSync(join(clone, 'out.txt'), 'utf8'), clone };
    },
    gates: () => readFileSync(join(dir, 'gates.log'), 'utf8').trim().split('\n'),
  };
}

const out = (r) => r.stdout + r.stderr;

test('REQ-SHIP-30 two branches that both change a generated file merge; the train rebuilds it with its command', () => {
  const w = world({ 'out.txt': 'node gen.js' });
  w.branch('feat/a', 1, 'a');
  w.branch('feat/b', 2, 'b');
  const r = w.ship();
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /MERGED feat\/a, feat\/b/);
  assert.doesNotMatch(out(r), /skip feat\/b/);
  const { merged, expected, clone } = w.result();
  assert.equal(merged, 'a\nb\n', 'both parts are in the rebuilt file');
  assert.equal(merged, expected, 'out.txt equals the output of node gen.js on the result');
  assert.equal(w.gates().length, 1, 'one gate for the train');
  assert.equal(w.g(clone, 'status', '--porcelain'), '', 'no conflict markers or stray files were committed');
});

test('REQ-SHIP-30 keel.json `generated` is an optional table of a relative path to a non-empty command', () => {
  const repo = tmp('cfg-gen-');
  const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  const at = (generated) => {
    const json = { checks: { test: 'node --test' }, testCommand: 'node --test' };
    if (generated !== undefined) json.generated = generated;
    writeFileSync(join(repo, 'keel.json'), JSON.stringify(json));
    g('add', '-A');
    g('commit', '-q', '--allow-empty', '-m', 'chore: config');
    return () => loadConfig(repo, 'HEAD');
  };
  assert.deepEqual(at(undefined)().generated, {}, 'no generated files by default');
  assert.deepEqual(at({ 'dist/mcp.mjs': 'npm run bundle' })().generated, { 'dist/mcp.mjs': 'npm run bundle' });
  assert.throws(at(['dist/mcp.mjs']), /"generated" must be a table of path to command/);
  assert.throws(at({ 'dist/mcp.mjs': '' }), /"generated" must be a table of path to command/);
  assert.throws(at({ '../x': 'make' }), /generated path "\.\.\/x" must be relative inside the repo/);
  assert.throws(at({ '/x': 'make' }), /generated path "\/x" must be relative inside the repo/);
  assert.throws(at({ './x': 'make' }), /generated path "\.\/x" must be relative inside the repo, as git prints it/);
});

test('REQ-SHIP-31 when another file also conflicts, the branch is skipped with the same reason', () => {
  const w = world({ 'out.txt': 'node gen.js' });
  w.branch('feat/a', 1, 'a', { 'a.txt': 'from a\n' });
  w.branch('feat/b', 2, 'b', { 'a.txt': 'from b\n' });
  const r = w.ship();
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /skip feat\/b: conflicts with the train in a\.txt, out\.txt/);
  assert.match(out(r), /MERGED feat\/a\b/);
  assert.equal(w.result().merged, 'a\n');
});

test('REQ-SHIP-31 when the generated command exits non-zero, the branch is skipped with the same reason', () => {
  const w = world({ 'out.txt': 'node fail.js' });
  w.branch('feat/a', 1, 'a');
  w.branch('feat/b', 2, 'b');
  const r = w.ship();
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /skip feat\/b: conflicts with the train in out\.txt/);
  assert.match(out(r), /MERGED feat\/a\b/);
  assert.equal(w.result().merged, 'a\n');
});

test('REQ-SHIP-30 ship refuses a keel.json whose `generated` is not a table of path to command', () => {
  const w = world(['out.txt']);
  w.branch('feat/a', 1, 'a');
  const r = w.ship();
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /keel\.json: "generated" must be a table of path to command/);
});

test('REQ-SHIP-31 when the train has no copy of the generated file, the branch is skipped with the same reason', () => {
  const w = world({ 'out.txt': 'node gen.js' });
  w.branch('feat/a', 1, 'a', { 'out.txt': null }, { gen: false }); // the train deletes out.txt
  w.branch('feat/b', 2, 'b');
  const r = w.ship();
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /skip feat\/b: conflicts with the train in out\.txt/);
  assert.match(out(r), /MERGED feat\/a\b/);
});

test('REQ-SHIP-31 when a commit hook refuses the rebuilt merge, the branch is skipped with the same reason', () => {
  const w = world({ 'out.txt': 'node gen.js' });
  w.branch('feat/a', 1, 'a');
  w.branch('feat/b', 2, 'b');
  const hooks = join(w.dir, 'hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho refused by pre-commit >&2\nexit 1\n');
  chmodSync(join(hooks, 'pre-commit'), 0o755);
  w.g(w.primary, 'config', 'core.hooksPath', hooks); // the train worktree shares the repo's config
  const r = w.ship();
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /refused by pre-commit/);
  assert.match(out(r), /skip feat\/b: conflicts with the train in out\.txt/);
  assert.match(out(r), /MERGED feat\/a\b/);
});

test('REQ-SHIP-30 the generated command runs without secret-looking environment variables, as keel checks do', () => {
  const w = world({ 'out.txt': 'node env.js' }, { DEMO_ACCESS_KEY: ['not', 'shown'].join('-') });
  w.branch('feat/a', 1, 'a');
  w.branch('feat/b', 2, 'b');
  const r = w.ship();
  assert.equal(r.status, 0, out(r));
  assert.equal(w.result().merged, 'unset', 'the command did not see DEMO_ACCESS_KEY');
});

// The generator lives in node_modules, as esbuild and tsx do: only `install` puts it in the train worktree.
const INSTALL = 'mkdir -p node_modules && cp gen.js node_modules/gen.js';

test('REQ-SHIP-35 the install command runs in the train worktree before a generated command that needs a package', () => {
  const w = world({ 'out.txt': 'node node_modules/gen.js' }, {}, INSTALL);
  w.branch('feat/a', 1, 'a');
  w.branch('feat/b', 2, 'b');
  const r = w.ship();
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /feat\/b: installing with `mkdir -p node_modules/);
  const { merged, clone } = w.result();
  assert.equal(merged, 'a\nb\n');
  assert.equal(w.g(clone, 'ls-files', 'node_modules'), '', 'no package is committed');
});

test('REQ-SHIP-35 when the install command fails, the branch is skipped and the generated command does not run', () => {
  const w = world({ 'out.txt': 'node gen.js' }, {}, 'echo no registry >&2; exit 1');
  w.branch('feat/a', 1, 'a');
  w.branch('feat/b', 2, 'b');
  const r = w.ship();
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), /no registry/);
  assert.doesNotMatch(out(r), /rebuilding out\.txt/);
  assert.match(out(r), /skip feat\/b: conflicts with the train in out\.txt/);
  assert.match(out(r), /MERGED feat\/a\b/);
});

test('REQ-SHIP-35 a train without a generated conflict does not install', () => {
  const w = world({ 'out.txt': 'node gen.js' }, {}, 'exit 1');
  w.branch('feat/a', 1, 'a');
  const r = w.ship();
  assert.equal(r.status, 0, out(r));
  assert.doesNotMatch(out(r), /installing/);
});
