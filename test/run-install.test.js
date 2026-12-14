import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { run, worktreeInstallLine } from '../src/run.js';
import { BUGGY, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const card = () => parseCard('# T-94: fix add\nkind: chore\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');

let seen;
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
  seen = join(tmp('keel-seen-'), 'seen.txt');
});

/** A tier that writes what its worktree holds at the start of its turn to `seen`, then builds like fake-worker `good`. */
const recording = () => ({
  provider: 'exec',
  model: 'm',
  effort: 'high',
  command: [
    'sh',
    '-c',
    `{ test -f node_modules/pkg.txt && echo deps; test -L node_modules && echo linked; } >> "$1"; exec node "$2" good`,
    'sh',
    seen,
    FAKE,
  ],
});

/** A repo whose main checkout has an installed node_modules, ignored by git, as after npm install. */
function repoWithModules() {
  const { dir } = fixtureRepo({ ...BUGGY, '.gitignore': 'node_modules/\n' });
  mkdirSync(join(dir, 'node_modules'));
  writeFileSync(join(dir, 'node_modules', 'pkg.txt'), 'main\n');
  return dir;
}

const INSTALL = 'mkdir -p node_modules && echo installed > node_modules/pkg.txt';

test('REQ-RUN-94 with install set, the builder worktree has its dependencies installed, not linked, before the first worker turn', () => {
  const dir = repoWithModules();
  const lines = [];
  const config = fixtureConfig({ tiers: [recording()], learnStart: false, maxAttempts: 1, install: INSTALL });
  const r = run({ repo: dir, card: card(), config, log: (l) => lines.push(l) });
  assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n'), ['deps'], 'installed by Keel, not a symlink to the main checkout');
  assert.ok(
    lines.some((l) => /^install: ran in the worktree/.test(l)),
    lines.join('\n'),
  );
  assert.equal(r.pass, true, r.failure);
});

test('REQ-RUN-94 a failed install in the builder worktree is logged with its output, and the worker still runs', () => {
  const dir = repoWithModules();
  const lines = [];
  const config = fixtureConfig({
    tiers: [recording()],
    learnStart: false,
    maxAttempts: 1,
    install: 'echo lockfile out of date >&2; exit 7',
  });
  run({ repo: dir, card: card(), config, log: (l) => lines.push(l) });
  assert.ok(existsSync(seen), 'the worker ran');
  assert.equal(readFileSync(seen, 'utf8').trim(), '', 'no dependencies, and none linked (REQ-GATE-16)');
  const line = lines.find((l) => l.startsWith('install failed in the worktree'));
  assert.ok(line, lines.join('\n'));
  assert.match(line, /exit 7/);
  assert.match(line, /lockfile out of date/);
});

test('REQ-RUN-94 a timed-out install in the builder worktree is logged with its limit, not a null exit code', () => {
  const line = worktreeInstallLine({ code: null, signal: 'SIGTERM', out: 'npm warn deprecated x\n', timedOut: true });
  assert.match(line, /^install failed in the worktree \(install ran past its 900 s limit of awake time/);
  assert.doesNotMatch(line, /exit null/);
  assert.match(line, /npm warn deprecated x/);
});

test('REQ-RUN-94 without install, Keel runs no install and links the shared dirs into the builder worktree as before', () => {
  const dir = repoWithModules();
  const lines = [];
  const config = fixtureConfig({ tiers: [recording()], learnStart: false, maxAttempts: 1 });
  run({ repo: dir, card: card(), config, log: (l) => lines.push(l) });
  assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n'), ['deps', 'linked']);
  assert.ok(!lines.some((l) => /install/.test(l)), lines.join('\n'));
});
