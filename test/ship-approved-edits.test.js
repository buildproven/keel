// REQ-SHIP-32: a test edit another model only approved (REQ-RUN-30) stays proved (REQ-GATE-44) in the merge train, not
// exempt as a human allowEdits (BUI-2687).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CardError, parseCard as keelParseCard } from '../src/config.js';
import { builtCardFile, readBuiltCard, run } from '../src/run.js';
import { builtCardText, parseCard as shipParseCard } from '../src/ship.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEEL = join(ROOT, 'bin', 'keel.js');
const out = (r) => `${r.stdout}${r.stderr}`;

const BASE_TEST = "import assert from 'node:assert';\nassert.strictEqual(1 + 1, 2);\nassert.ok(true);\n";
const KEPT_TEST = `${BASE_TEST}// updated for the card\n`;
const DROPPED_TEST = "import assert from 'node:assert';\nassert.strictEqual(1 + 1, 2);\n// updated for the card\n";

/**
 * A repo with a bare origin and a keel.json, the real `keel` behind a wrapper on PATH (it logs the card and drops
 * `--status`, which would post to GitHub), and a fake `gh` that keeps PRs in gh.json and merges by pushing the head.
 */
function world() {
  const dir = tmp('ship-approved-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const gitconfig = join(dir, 'gitconfig');
  writeFileSync(gitconfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const keelState = join(dir, 'keel-state');
  const env = {
    ...process.env,
    HOME: dir,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    SHIP_STATE_DIR: join(dir, 'ship-state'),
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
  const testCommand = 'for f in test/*.test.js; do node "$f" || exit 1; done';
  files({
    'package.json': '{"type":"module"}\n',
    'keel.json': `${JSON.stringify({ checks: { test: testCommand }, testCommand, review: false })}\n`,
    'src/x.js': 'export const x = 1;\n',
    'test/a.test.js': BASE_TEST,
    'test/b.test.js': BASE_TEST,
  });
  g(primary, 'add', '-A');
  g(primary, 'commit', '-q', '-m', 'chore: base');
  g(primary, 'push', '-q', 'origin', 'HEAD:main');
  g(primary, 'remote', 'set-head', 'origin', '--auto');
  writeFileSync(join(dir, 'gh.json'), JSON.stringify({ prs: [] }));
  const cards = join(dir, 'cards.log');
  writeFileSync(
    join(bin, 'keel'),
    `#!/usr/bin/env node
const fs = require('fs');
const { spawnSync } = require('child_process');
const a = process.argv.slice(2).filter((x) => x !== '--status');
fs.appendFileSync(${JSON.stringify(cards)}, fs.readFileSync(a[a.indexOf('--card') + 1], 'utf8') + '\\n');
const r = spawnSync(process.execPath, [${JSON.stringify(KEEL)}, ...a], { stdio: 'inherit' });
process.exit(r.status ?? 1);
`,
  );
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
if (a[0] === 'pr' && a[1] === 'view') { console.log('CLEAN'); process.exit(0); }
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
    cards: () => readFileSync(cards, 'utf8'),
    ship: (...args) => spawnSync(process.execPath, [KEEL, 'ship', ...args], { cwd: dir, env, encoding: 'utf8' }),
    /** `keel/<id>`: the commits a passing run made (`built`), then any pushed after it (`later`); and its card record. */
    built(id, testPath, built, later = null) {
      g(primary, 'checkout', '-q', '-b', `keel/${id}`, 'origin/main');
      for (const [msg, entries] of [[`chore(${id}): built`, built], ...(later ? [[`chore(${id}): later`, later]] : [])]) {
        files(entries);
        g(primary, 'add', '-A');
        g(primary, 'commit', '-q', '-m', msg);
      }
      g(primary, 'push', '-q', 'origin', `keel/${id}`);
      g(primary, 'checkout', '-q', 'main');
      const saved = process.env.KEEL_STATE_DIR;
      process.env.KEEL_STATE_DIR = keelState;
      try {
        // ship finds its primary checkout through git, which gives the real path; keel run keys the record the same way.
        const file = builtCardFile(realpathSync(primary), id);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(
          file,
          JSON.stringify({
            id,
            title: `${id}: Change code`,
            kind: 'chore',
            size: 'S',
            paths: Object.keys({ ...built, ...later }),
            newPaths: [],
            allowEdits: [testPath],
            approvedEdits: [testPath],
            acceptance: [],
            heldOut: null,
            text: `# ${id}: Change code\n\n## Requirements\n\n- the code shall change.\n`,
          }),
        );
      } finally {
        if (saved === undefined) delete process.env.KEEL_STATE_DIR;
        else process.env.KEEL_STATE_DIR = saved;
      }
    },
  };
}

test('REQ-SHIP-32 a train fails at locked when a test another model approved loses an assertion after the run', () => {
  const w = world();
  w.built(
    'BUI-9',
    'test/a.test.js',
    { 'src/x.js': 'export const x = 2;\n', 'test/a.test.js': KEPT_TEST },
    { 'test/a.test.js': DROPPED_TEST },
  );
  const r = w.ship(w.primary, 'keel/BUI-9');
  assert.notEqual(r.status, 0, out(r));
  assert.match(out(r), /FAIL locked/);
  assert.match(out(r), /assertions drop from 2 to 1/);
  assert.match(w.cards(), /^approvedEdits: test\/a\.test\.js$/m);
});

test('REQ-SHIP-32 the same branches without that commit pass, and the train card holds the union of approvedEdits', () => {
  const w = world();
  w.built('BUI-9', 'test/a.test.js', { 'src/x.js': 'export const x = 2;\n', 'test/a.test.js': KEPT_TEST });
  w.built('BUI-10', 'test/b.test.js', { 'src/y.js': 'export const y = 2;\n', 'test/b.test.js': KEPT_TEST });
  const r = w.ship(w.primary, 'keel/BUI-9', 'keel/BUI-10');
  assert.equal(r.status, 0, out(r));
  assert.match(w.cards(), /^approvedEdits: test\/a\.test\.js, test\/b\.test\.js$/m);
  assert.match(w.cards(), /^allowEdits: test\/a\.test\.js, test\/b\.test\.js$/m);
});

test('REQ-SHIP-32 keel run keeps approvedEdits in the card record of a passing run', () => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  const { dir } = fixtureRepo();
  const JSON_OUT = 'console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));';
  const builder = {
    provider: 'exec',
    family: 'claude',
    model: 'exec-build',
    effort: 'low',
    command: [
      'node',
      '-e',
      `const fs = require('fs'); const p = fs.readFileSync(0, 'utf8');
if (!p.includes('Keel approved allowEdits')) fs.writeFileSync('KEEL_BLOCKED', 'The existing test asserts the old behavior.\\nallowEdits: test/basic.test.js\\n');
else {
  fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
  fs.appendFileSync('test/basic.test.js', '// updated for REQ-ADD-1\\n');
  fs.writeFileSync('test/add.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(2, 3), 5);\\n");
}
${JSON_OUT}`,
    ],
  };
  const approver = {
    provider: 'exec',
    family: 'codex',
    model: 'exec-approve',
    effort: 'high',
    command: [
      'node',
      '-e',
      `const p = require('fs').readFileSync(0, 'utf8');
console.log(p.includes('asks to edit existing test files') ? 'APPROVE: REQ-ADD-1 changes what add returns' : 'VERDICT: pass');`,
    ],
  };
  const card = keelParseCard('# BUI-9: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
  const r = run({ repo: dir, card, config: fixtureConfig({ review: true, tiers: [builder, approver] }) });
  assert.equal(r.pass, true, r.failure);
  const record = readBuiltCard(dir, 'BUI-9');
  assert.deepEqual(record.allowEdits, ['test/basic.test.js']);
  assert.deepEqual(record.approvedEdits, ['test/basic.test.js']);
  // Ship's card from that record carries the field, and keel reads it back.
  const text = builtCardText(record);
  assert.match(text, /^approvedEdits: test\/basic\.test\.js$/m);
  assert.deepEqual(keelParseCard(text).approvedEdits, ['test/basic.test.js']);
  assert.deepEqual(shipParseCard(text, 'built.md').approvedEdits, ['test/basic.test.js']);
  // A record from before approvedEdits was kept still makes a card both parsers read, with none approved.
  const legacy = builtCardText({ ...record, approvedEdits: undefined });
  assert.doesNotMatch(legacy, /approvedEdits/);
  assert.equal(keelParseCard(legacy).approvedEdits, undefined, 'a card without the field keeps its hash (REQ-RUN-17)');
  assert.deepEqual(shipParseCard(legacy, 'legacy.md').approvedEdits, []);
});

test('REQ-SHIP-32 both card parsers refuse approvedEdits that names a path allowEdits does not', () => {
  const head = '# BUI-1: x\nkind: chore\nsize: S\n';
  const bad = [`${head}approvedEdits: test/a.test.js\n`, `${head}allowEdits: test/b.test.js\napprovedEdits: test/a.test.js\n`];
  for (const text of bad) {
    assert.throws(
      () => keelParseCard(text, 'c.md'),
      (e) => e instanceof CardError && /approvedEdits.*test\/a\.test\.js.*allowEdits/.test(e.message),
    );
    assert.throws(() => shipParseCard(text, 'c.md'), /approvedEdits.*test\/a\.test\.js.*allowEdits/);
  }
  const good = `${head}allowEdits: test/a.test.js, test/b.test.js\napprovedEdits: test/a.test.js\n`;
  assert.deepEqual(keelParseCard(good, 'c.md').approvedEdits, ['test/a.test.js']);
  assert.deepEqual(shipParseCard(good, 'c.md').approvedEdits, ['test/a.test.js']);
});
