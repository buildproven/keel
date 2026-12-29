// REQ-LED-23: the ledger rows of a prevention card's run, and its train row, name the recur class it should stop (BUI-2736).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { builtCardFile, run } from '../src/run.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const KEEL = fileURLToPath(new URL('../bin/keel.js', import.meta.url));
const builder = { provider: 'exec', model: 'exec-good', effort: 'low', command: ['node', FAKE, 'good'] };
const HELD = "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(1, 1), 2);\n";
const author = {
  provider: 'exec',
  model: 'exec-author',
  effort: 'high',
  command: [
    'node',
    '-e',
    `const fs = require('fs');
fs.readFileSync(0);
fs.mkdirSync('test', { recursive: true });
fs.writeFileSync('test/held.test.js', ${JSON.stringify(HELD)});
console.log(JSON.stringify({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));`,
  ],
};
const PREVENTION = '## Root cause\n\nadd subtracts.\n\n## Prevention\n\nA test pins add.\nRecur class: test flaky\n';
const card = (id, prevention) =>
  parseCard(`# ${id}: fix add\nkind: bug\nsize: M\n\n## Requirements\n- REQ-ADD-1: add(a, b) shall return a + b.\n\n${prevention}`);

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

test('REQ-LED-23 every ledger row keel run writes for a card with "Recur class: test flaky" carries prevents', () => {
  const { dir } = fixtureRepo();
  const config = fixtureConfig({ tiers: [builder, author], heldOutAuthorTier: 1, learnStart: false });
  const r = run({ repo: dir, card: card('T-4', PREVENTION), config });
  assert.equal(r.pass, true, r.failure);
  const rows = readLedger().filter((x) => x.card === 'T-4');
  assert.deepEqual(
    rows.map((x) => x.role ?? 'build'),
    ['held-out-author', 'build'],
    'an authoring row and a build row',
  );
  for (const row of rows) assert.equal(row.prevents, 'test flaky', JSON.stringify(row));
});

test('REQ-LED-23 a card without a Recur class line writes rows with no prevents field', () => {
  const { dir } = fixtureRepo();
  const config = fixtureConfig({ tiers: [builder, author], heldOutAuthorTier: 1, learnStart: false });
  const r = run({ repo: dir, card: card('T-5', '## Prevention\n\nA test pins add.\n'), config });
  assert.equal(r.pass, true, r.failure);
  const rows = readLedger().filter((x) => x.card === 'T-5');
  assert.equal(rows.length, 2);
  for (const row of rows) assert.ok(!Object.hasOwn(row, 'prevents'), JSON.stringify(row));
});

const FIX_BUILDER = `
const fs = require('fs');
const [calls] = process.argv.slice(2);
const n = fs.existsSync(calls) ? Number(fs.readFileSync(calls, 'utf8')) : 0;
fs.writeFileSync(calls, String(n + 1));
fs.readFileSync(0);
if (n === 0) {
  fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
  fs.mkdirSync('test', { recursive: true });
  fs.writeFileSync('test/add.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(2, 3), 5);\\n");
} else {
  fs.writeFileSync('test/add-negative.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(-2, -3), -5);\\n");
}
console.log(JSON.stringify({ result: 'done', session_id: 'builder-session', total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5 } }));
`;
const REVIEWER = `
const fs = require('fs');
const [calls] = process.argv.slice(2);
const n = fs.existsSync(calls) ? Number(fs.readFileSync(calls, 'utf8')) : 0;
fs.writeFileSync(calls, String(n + 1));
fs.readFileSync(0);
console.log(n === 0 ? 'FINDING low src/add.js:1 negative sums need a test\\nVERDICT: pass' : 'VERDICT: pass');
console.log(JSON.stringify({ total_cost_usd: 0.03, usage: { input_tokens: 7, output_tokens: 3 } }));
`;

test('REQ-LED-23 the fix-findings row of a prevention card carries prevents too', () => {
  const scripts = tmp('keel-scripts-');
  writeFileSync(join(scripts, 'builder.js'), FIX_BUILDER);
  writeFileSync(join(scripts, 'reviewer.js'), REVIEWER);
  const config = fixtureConfig({
    review: true,
    learnStart: false,
    fixLowFindings: true,
    tiers: [
      {
        provider: 'exec',
        family: 'claude',
        model: 'builder',
        effort: 'high',
        command: ['node', join(scripts, 'builder.js'), join(scripts, 'builder-calls')],
      },
      {
        provider: 'exec',
        family: 'codex',
        model: 'reviewer',
        effort: 'high',
        command: ['node', join(scripts, 'reviewer.js'), join(scripts, 'reviewer-calls')],
      },
    ],
  });
  const s = parseCard(`# T-6: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n\n${PREVENTION}`);
  const { dir } = fixtureRepo();
  const r = run({ repo: dir, card: s, config });
  assert.equal(r.pass, true, r.failure);
  const rows = readLedger().filter((x) => x.card === 'T-6');
  assert.ok(
    rows.some((x) => x.role === 'fix-findings'),
    JSON.stringify(rows.map((x) => x.role)),
  );
  for (const row of rows) assert.equal(row.prevents, 'test flaky', JSON.stringify(row));
});

/**
 * A repo with a bare origin, a fake `keel` on PATH that passes every gate (or fails each at `test` when `fail` is set),
 * and a fake `gh` that keeps PRs in gh.json, reports the merge state written to `merge-state`, and merges by pushing.
 */
function world({ fail = false } = {}) {
  const dir = tmp('ship-prevents-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const gitconfig = join(dir, 'gitconfig');
  writeFileSync(gitconfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const keelState = join(dir, 'keel-state');
  const shipState = join(dir, 'ship-state');
  const env = {
    ...process.env,
    HOME: dir,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    SHIP_STATE_DIR: shipState,
    SHIP_TMPDIR: dir,
    SHIP_POLL_MS: '0',
    KEEL_STATE_DIR: keelState,
  };
  const remote = join(dir, 'remote.git');
  const primary = join(dir, 'work', 'app');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  mkdirSync(join(dir, 'work'));
  execFileSync('git', ['clone', '-q', remote, primary], { env });
  const files = (entries) => {
    for (const [p, c] of Object.entries(entries)) {
      mkdirSync(dirname(join(primary, p)), { recursive: true });
      writeFileSync(join(primary, p), c);
    }
  };
  files({ 'package.json': '{"type":"module"}\n', 'keel.json': '{"review":false}\n', 'src/x.js': 'export const x = 1;\n' });
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  writeFileSync(join(dir, 'gh.json'), JSON.stringify({ prs: [] }));
  const mergeState = join(dir, 'merge-state');
  writeFileSync(mergeState, 'CLEAN');
  writeFileSync(join(bin, 'keel'), `#!/bin/sh\n${fail ? 'echo "keel: FAIL test"; exit 1' : 'echo "keel: PASS"; exit 0'}\n`);
  chmodSync(join(bin, 'keel'), 0o755);
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const file = ${JSON.stringify(join(dir, 'gh.json'))};
const a = process.argv.slice(2);
const opt = (k) => a[a.indexOf(k) + 1];
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const find = (ref) => state.prs.find((p) => String(p.number) === String(ref).split('/').pop());
if (a[0] === 'pr' && a[1] === 'list') { console.log(JSON.stringify(state.prs.filter((p) => p.state === 'OPEN'))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const number = 100 + state.prs.length;
  const url = 'https://github.com/o/app/pull/' + number;
  state.prs.push({ number, url, headRefName: opt('--head'), base: opt('--base'), title: opt('--title'), body: '', state: 'OPEN' });
  save(); console.log(url); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'view') { console.log(fs.readFileSync(${JSON.stringify(mergeState)}, 'utf8')); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'checks') process.exit(0);
if (a[0] === 'pr' && a[1] === 'merge') {
  const pr = find(a[2]);
  execFileSync('git', ['push', '-q', 'origin', opt('--match-head-commit') + ':refs/heads/' + pr.base], { cwd: process.cwd() });
  pr.state = 'MERGED'; save(); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'close') { find(a[2]).state = 'CLOSED'; save(); process.exit(0); }
process.exit(1);
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  return {
    primary,
    setMergeState: (s) => writeFileSync(mergeState, s),
    ship: (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' }),
    results: () =>
      readFileSync(join(shipState, 'app', 'results.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l)),
    /** Branch `keel/<id>` with one new file, and the card record of the `keel run` that built it, with `text`. */
    built(id, text) {
      g(primary, 'checkout', '-q', '-b', `keel/${id}`, 'origin/main');
      files({ [`src/${id}.js`]: `export const v = '${id}';\n` });
      g(primary, 'add', '-A');
      g(primary, 'commit', '-q', '-m', `fix(${id}): built`);
      g(primary, 'push', '-q', 'origin', `keel/${id}`);
      g(primary, 'checkout', '-q', 'main');
      const saved = process.env.KEEL_STATE_DIR;
      process.env.KEEL_STATE_DIR = keelState;
      try {
        const file = builtCardFile(realpathSync(primary), id);
        mkdirSync(dirname(file), { recursive: true });
        const record = { id, title: `${id}: fix`, kind: 'bug', size: 'S', paths: [`src/${id}.js`], newPaths: [`src/${id}.js`] };
        writeFileSync(file, JSON.stringify({ ...record, allowEdits: [], approvedEdits: [], acceptance: [], heldOut: null, text }));
      } finally {
        process.env.KEEL_STATE_DIR = saved;
      }
    },
  };
}

const out = (r) => `${r.stdout}${r.stderr}`;
const prevented = (id) => `# ${id}: fix\n\n## Requirements\n\n- the code shall change.\n\n${PREVENTION}`;
const plain = (id) => `# ${id}: fix\n\n## Requirements\n\n- the code shall change.\n`;
const MEMBERS = [{ branch: 'keel/BUI-9', prevents: 'test flaky' }, 'keel/BUI-10'];

test('REQ-LED-23 the train row of keel ship carries each member prevents in its member list', () => {
  const w = world();
  w.built('BUI-9', prevented('BUI-9'));
  w.built('BUI-10', plain('BUI-10'));
  const r = w.ship(w.primary, 'keel/BUI-9', 'keel/BUI-10');
  assert.equal(r.status, 0, out(r));
  const [row] = w.results();
  assert.equal(row.outcome, 'merged', JSON.stringify(row));
  assert.deepEqual(row.members, MEMBERS);
  const status = spawnSync(process.execPath, [KEEL, 'ship', 'status', w.primary], {
    cwd: w.primary,
    env: { ...process.env, SHIP_STATE_DIR: join(w.primary, '..', '..', 'ship-state') },
    encoding: 'utf8',
  });
  assert.match(status.stdout, /\[keel\/BUI-9, keel\/BUI-10\]/, out(status));
});

test('REQ-LED-23 a train that fails, and every member failing alone, still records each member prevents', () => {
  const w = world({ fail: true });
  w.built('BUI-9', prevented('BUI-9'));
  w.built('BUI-10', plain('BUI-10'));
  const r = w.ship(w.primary, 'keel/BUI-9', 'keel/BUI-10');
  assert.notEqual(r.status, 0, out(r));
  const [row] = w.results();
  assert.equal(row.outcome, 'blocked', JSON.stringify(row));
  assert.deepEqual(row.members, MEMBERS);
});

test('REQ-LED-23 a train left open and finished by a later run records each member prevents both times', () => {
  const w = world();
  w.built('BUI-9', prevented('BUI-9'));
  w.built('BUI-10', plain('BUI-10'));
  w.setMergeState('DIRTY');
  const first = w.ship(w.primary, 'keel/BUI-9', 'keel/BUI-10');
  assert.notEqual(first.status, 0, out(first));
  w.setMergeState('CLEAN');
  const second = w.ship(w.primary);
  assert.equal(second.status, 0, out(second));
  const [open, done] = w.results();
  assert.equal(open.outcome, 'not merged', JSON.stringify(open));
  assert.deepEqual(open.members, MEMBERS);
  assert.equal(done.earlierRun, true, JSON.stringify(done));
  assert.deepEqual(done.members, MEMBERS);
});
