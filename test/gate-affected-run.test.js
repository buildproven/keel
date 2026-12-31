import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { loadConfig, parseCard } from '../src/config.js';
import { gate, stageLine } from '../src/gate.js';
import { gateDescription } from '../src/status.js';
import { commit, fixtureRepo, g, tmp } from './helpers.js';

const bug = parseCard('# T-1: fix a\nkind: bug\nsize: S\n\n## Requirements\n- REQ-A-1: a shall add.\n');
const chore = parseCard('# T-2: tidy\nkind: chore\nsize: S\n\n## Requirements\n- REQ-A-2: tidy.\n');

/**
 * The fixture's runner: it records its role (`all` for testCommand, `files` for testFilesCommand), the files it was
 * given, and where it ran (`base` when HEAD is $AR_BASE, else `head`), one JSON file per run in $AR_LOG. `all` runs the
 * top-level test/*.test.js only; `files` runs the files it is given. Each file prints `ok <path>` or `FAILED <path>`.
 * With $AR_FLAKY set, the first head run fails and creates that file. With $AR_LOAD set (a counter file), the first two
 * head runs given more than one file fail naming test/a.test.js, which passes alone: a REQ-GATE-77 load flake.
 */
const RUNNER = `import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const bump = (file) => {
  const n = (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0) + 1;
  writeFileSync(file, String(n));
  return n;
};
const [role = 'all', ...given] = process.argv.slice(2);
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const where = sha === process.env.AR_BASE ? 'base' : 'head';
writeFileSync(join(process.env.AR_LOG, \`\${process.hrtime.bigint()}-\${process.pid}.json\`), JSON.stringify({ role, files: given, where }));
if (where === 'head' && process.env.AR_FLAKY && !existsSync(process.env.AR_FLAKY)) {
  writeFileSync(process.env.AR_FLAKY, '');
  console.log('failed once');
  process.exitCode = 1;
} else if (where === 'head' && process.env.AR_LOAD && given.length > 1 && bump(process.env.AR_LOAD) <= 2) {
  console.log('FAILED test/a.test.js');
  process.exitCode = 1;
} else {
  const files = role === 'files' ? given : readdirSync('test').filter((f) => f.endsWith('.test.js')).map((f) => \`test/\${f}\`);
  for (const f of files) {
    const r = spawnSync(process.execPath, [f], { encoding: 'utf8' });
    console.log(\`\${r.status === 0 ? 'ok' : 'FAILED'} \${f}\`);
    if (r.status !== 0) process.exitCode = 1;
  }
}
`;

const BASE = {
  'run.mjs': RUNNER,
  'src/a.js': 'export const add = (x, y) => x - y;\n',
  'src/b.js': 'export const b = 1;\n',
  'test/a.test.js': "import assert from 'node:assert';\nimport { add } from '../src/a.js';\nassert.strictEqual(typeof add, 'function');\n",
  'test/other.test.js': "import assert from 'node:assert';\nimport { b } from '../src/b.js';\nassert.strictEqual(b, 1);\n",
};
const keelJson = (over = {}) =>
  JSON.stringify({
    checks: { test: 'node run.mjs all' },
    testCommand: 'node run.mjs all',
    testFilesCommand: 'node run.mjs files {files}',
    review: false,
    lastResort: [],
    ...over,
  });
const FIX = { 'src/a.js': 'export const add = (x, y) => x + y;\n' };
const NEW_TEST = "import assert from 'node:assert';\nimport { add } from '../src/a.js';\nassert.strictEqual(add(2, 3), 5);\n";
const LOCK = `${JSON.stringify({ name: 'x', lockfileVersion: 3, requires: true, packages: { '': { name: 'x' } } })}\n`;

let log;
let stateRoot;
beforeEach(() => {
  stateRoot = tmp('keel-ar-state-');
  process.env.KEEL_STATE_DIR = stateRoot;
  log = tmp('keel-ar-log-');
  process.env.AR_LOG = log;
  delete process.env.AR_FLAKY;
  delete process.env.AR_LOAD;
});

/** Gate `files` committed on a branch over a base holding keel.json (`over`); returns { receipt, config }. */
function gateChange(files, { card = bug, over = {} } = {}) {
  const { dir } = fixtureRepo(BASE);
  const base = commit(dir, { 'keel.json': keelJson(over) }, 'chore: policy');
  g(dir, 'checkout', '-q', '-b', 'change');
  commit(dir, files, 'fix: a');
  process.env.AR_BASE = base;
  const config = loadConfig(dir, base);
  const receipt = gate({ repo: dir, base, card, config, receiptDir: join(stateRoot, 'receipts') });
  return { receipt, config };
}

/** Every recorded run, then emptied. */
function runs() {
  const names = readdirSync(log).filter((f) => f.endsWith('.json'));
  const out = names.sort().map((f) => JSON.parse(readFileSync(join(log, f), 'utf8')));
  for (const f of names) rmSync(join(log, f));
  return out;
}

const step = (r, name = 'test') => r.results.find((x) => x.name === name);
const show = (r) => JSON.stringify(r.results, null, 1);
const timesRow = () => readFileSync(join(stateRoot, 'gate-times.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1);

test('REQ-GATE-105 an affected gate runs testFilesCommand with the scope files on head, never testCommand', () => {
  const { receipt } = gateChange({ ...FIX, 'test/new.test.js': NEW_TEST });
  assert.equal(receipt.pass, true, show(receipt));
  const head = runs().filter((x) => x.where === 'head');
  assert.deepEqual(
    head.filter((x) => x.role === 'all'),
    [],
    'testCommand ran on head',
  );
  assert.ok(
    head.some((x) => x.role === 'files' && x.files.join(' ') === 'test/a.test.js test/new.test.js'),
    JSON.stringify(head),
  );
  assert.equal(step(receipt).pass, true);
});

test('REQ-GATE-105 a lockfile change (full scope) runs testCommand on head', () => {
  const { receipt } = gateChange({ 'package-lock.json': LOCK }, { card: chore });
  assert.equal(receipt.pass, true, show(receipt));
  const head = runs().filter((x) => x.where === 'head');
  assert.deepEqual(
    head.map((x) => x.role),
    ['all'],
  );
});

test('REQ-GATE-105 a docs-only chore with no test reached runs no test command and passes with ran: false', () => {
  const { receipt } = gateChange({ 'docs/notes.md': 'notes\n' }, { card: chore });
  assert.equal(receipt.pass, true, show(receipt));
  assert.deepEqual(runs(), []);
  assert.equal(step(receipt).pass, true);
  assert.equal(step(receipt).ran, false);
});

test('REQ-GATE-105 a scoped run that fails once and then passes is flaky (REQ-GATE-18)', () => {
  process.env.AR_FLAKY = join(tmp('keel-ar-flaky-'), 'flaked');
  const { receipt } = gateChange({ ...FIX, 'test/new.test.js': NEW_TEST });
  assert.equal(step(receipt).pass, true, show(receipt));
  assert.equal(step(receipt).flaky, true, show(receipt));
  const head = runs().filter((x) => x.where === 'head');
  assert.deepEqual(
    head.filter((x) => x.role === 'all'),
    [],
  );
  assert.ok(head.filter((x) => x.files.join(' ') === 'test/a.test.js test/new.test.js').length >= 2, JSON.stringify(head));
});

test('REQ-GATE-105 the REQ-GATE-80 load-flaky rerun runs the same scoped command, not testCommand', () => {
  process.env.AR_LOAD = join(tmp('keel-ar-load-'), 'count');
  const { receipt } = gateChange({ ...FIX, 'test/new.test.js': NEW_TEST });
  assert.equal(step(receipt).pass, true, show(receipt));
  assert.deepEqual(step(receipt).flakyRetry, { files: ['test/a.test.js'] }, show(receipt));
  const head = runs().filter((x) => x.where === 'head');
  assert.deepEqual(
    head.filter((x) => x.role === 'all'),
    [],
  );
  assert.equal(head.filter((x) => x.files.join(' ') === 'test/a.test.js test/new.test.js').length, 3, JSON.stringify(head));
});

test('REQ-GATE-106 an affected gate names its scope in the receipt, the stage line, gate-times.jsonl and the status', () => {
  const { receipt, config } = gateChange({ ...FIX, 'test/new.test.js': NEW_TEST });
  assert.equal(receipt.pass, true, show(receipt));
  assert.deepEqual(step(receipt).scope, { mode: 'affected', files: ['test/a.test.js', 'test/new.test.js'] });
  assert.match(stageLine(step(receipt)), /^PASS test .*\(scope: affected, 2 files\)/);
  assert.equal(timesRow().scope, 'affected');
  assert.equal(gateDescription(receipt, config), 'passed; scope: affected (2 files); review off in keel.json');
  const reviewed = { ...receipt, results: [...receipt.results, { name: 'review', pass: true, problems: [], reviewer: 'exec/x/high' }] };
  assert.equal(gateDescription(reviewed, { ...config, review: true }), 'passed; scope: affected (2 files); review by exec/x/high');
});

test('REQ-GATE-106 a lockfile change names its full-suite trigger and path', () => {
  const { receipt, config } = gateChange({ 'package-lock.json': LOCK }, { card: chore });
  assert.equal(receipt.pass, true, show(receipt));
  assert.deepEqual(step(receipt).scope, { mode: 'full', trigger: 'full-suite-path', path: 'package-lock.json' });
  assert.match(stageLine(step(receipt)), /\(scope: full: full-suite-path package-lock\.json\)/);
  assert.equal(timesRow().scope, 'full');
  assert.equal(gateDescription(receipt, config), 'passed; scope: full (full-suite-path: package-lock.json); review off in keel.json');
});

test('REQ-GATE-106 runner scope reads as runner, n paths', () => {
  const pass = (scope) => ({ pass: true, results: [{ name: 'test', pass: true, problems: [], scope }] });
  assert.equal(gateDescription(pass({ mode: 'runner', paths: 3 }), { review: true }), 'passed; scope: runner (3 paths)');
  assert.equal(
    stageLine({ name: 'test', pass: true, problems: [], scope: { mode: 'runner', paths: 3 } }),
    'PASS test (scope: runner, 3 paths)',
  );
  assert.equal(
    stageLine({ name: 'test', pass: true, problems: [], scope: { mode: 'full', trigger: 'config' } }),
    'PASS test (scope: full: config)',
  );
});

test('REQ-GATE-106 a long path is cut first so the description stays within 140 characters with scope: full', () => {
  const path = `${'deep/'.repeat(40)}package-lock.json`;
  const receipt = {
    pass: true,
    results: [
      { name: 'test', pass: true, problems: [], scope: { mode: 'full', trigger: 'full-suite-path', path } },
      { name: 'review', pass: true, problems: [], reviewer: 'exec/exec-review/high' },
    ],
  };
  const text = gateDescription(receipt, { review: true });
  assert.ok(text.length <= 140, text);
  assert.match(text, /^passed; scope: full \(full-suite-path: /);
  assert.match(text, /; review by exec\/exec-review\/high$/, 'the path is cut before the reviewer');
  const long = { ...receipt, results: [receipt.results[0], { ...receipt.results[1], reviewer: 'r'.repeat(200) }] };
  const cut = gateDescription(long, { review: true });
  assert.ok(cut.length <= 140, cut);
  assert.match(cut, /^passed; scope: full/);
});

test('REQ-GATE-106 a receipt with no scope, or no test step, keeps its description', () => {
  const review = { name: 'review', pass: true, problems: [], reviewer: 'exec/x/high' };
  const noScope = { pass: true, results: [{ name: 'test', pass: true, problems: [] }, review] };
  assert.equal(gateDescription(noScope, { review: true }), 'passed; review by exec/x/high');
  assert.equal(gateDescription({ pass: true, results: [review] }, { review: true }), 'passed; review by exec/x/high');
  assert.equal(gateDescription({ pass: true, results: [] }, { review: false }), 'passed; review off in keel.json');
});

const SUB_TEST = "import assert from 'node:assert';\nimport { add } from '../../src/a.js';\nassert.strictEqual(add(2, 3), 5);\n";

test('REQ-GATE-107 with a node --test testCommand, a new test outside its glob is unseen though the scoped run names it', () => {
  const { receipt } = gateChange(
    { ...FIX, 'test/sub/x.test.js': SUB_TEST },
    { over: { checks: { test: 'node --test test/*.test.js' }, testCommand: 'node --test test/*.test.js' } },
  );
  const head = runs().filter((x) => x.where === 'head');
  assert.ok(
    head.some((x) => x.role === 'files' && x.files.join(' ') === 'test/a.test.js test/sub/x.test.js'),
    JSON.stringify(head),
  );
  const row = step(receipt, 'targeted-on-head');
  assert.ok(row, show(receipt));
  assert.deepEqual(row.unseen, ['test/sub/x.test.js']);
  assert.equal(row.targeted, false);
});

test('REQ-GATE-107 with a testCommand that is not node --test, a file the scoped run names is seen', () => {
  const { receipt } = gateChange({ ...FIX, 'test/sub/x.test.js': SUB_TEST });
  const row = step(receipt, 'targeted-on-head');
  assert.ok(row, show(receipt));
  assert.equal(row.unseen, undefined, show(receipt));
  assert.equal(row.targeted, true);
});
