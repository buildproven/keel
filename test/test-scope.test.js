// REQ-GATE-103, REQ-GATE-104: the test scope a change gets from git alone: the full suite on a trigger, else the
// affected test files (BUI-2695).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig, parseCard } from '../src/config.js';
import { changedFiles } from '../src/git.js';
import { testScope } from '../src/test-scope.js';
import { commit, fixtureRepo, g } from './helpers.js';

const KEEL = {
  checks: { test: 'node --test test/*.test.js' },
  testCommand: 'node --test test/*.test.js',
  testFilesCommand: 'node --test {files}',
};

const BASE = {
  'src/a.js': 'export const a = 1;\n',
  'src/b.js': "import { a } from './a.js';\nexport const b = a + 1;\n",
  'src/c.js': 'export const c = 3;\n',
  'src/orphan.js': 'export const orphan = 0;\n',
  'src/app.py': 'print(1)\n',
  'src/lib/x.ts': 'export const x = 1;\n',
  'src/lib/y.ts': 'export const y = 1;\n',
  'src/pkg/index.js': 'export const p = 1;\n',
  'src/r.js': "module.exports = require('./r2');\n",
  'src/r2.js': 'module.exports = 2;\n',
  'src/dyn.js': 'export const d = 1;\n',
  'src/re.js': "export { d } from './dyn.js';\n",
  'scripts/run.sh': 'echo run\n',
  'docs/DESIGN.md': '# Design\n',
  'docs/NOTES.md': '# Notes\n',
  'test/helpers.js': 'export const help = 1;\n',
  'test/b.test.js': "import { b } from '../src/b.js';\nconsole.log(b);\n",
  'test/c.test.js': "// not about a.js\nimport { c } from '../src/c.js';\nconsole.log(c);\n",
  'test/d.test.js': "import { spawnSync } from 'node:child_process';\nspawnSync('sh', ['scripts/run.sh']);\n",
  'test/e.test.js': "import { readFileSync } from 'node:fs';\nreadFileSync('docs/DESIGN.md', 'utf8');\n",
  'test/f.test.js': '// see prerun.sh and run.sh.old\n',
  'test/x.test.js': "import { x } from '@/lib/x';\nconsole.log(x);\n",
  'test/y.test.js': "import { y } from '#lib/y';\nconsole.log(y);\n",
  'test/idx.test.js': "import { p } from '../src/pkg';\nconsole.log(p);\n",
  'test/req.test.cjs': "const r = require('../src/r');\nconsole.log(r);\n",
  'test/dyn.test.js': "const m = await import('../src/re');\nconsole.log(m);\n",
  'test/smoke.test.js': "console.log('smoke');\n",
};

const PLAIN_CARD = parseCard('# BUI-1: change\nkind: feature\nsize: S\n', 'card.md');

/** The scope of `change` (files, null deletes) over BASE plus `base`, with `keel` over KEEL as keel.json on base. */
function scope({ keel = {}, base = {}, change, card = PLAIN_CARD }) {
  const { dir, base: sha } = fixtureRepo({ ...BASE, 'keel.json': JSON.stringify({ ...KEEL, ...keel }), ...base });
  const head = commit(dir, change);
  const config = loadConfig(dir, sha);
  return testScope({ repo: dir, from: sha, base: sha, head, config, card, changed: changedFiles(sha, head, dir) });
}

const bump = (path) => ({ [path]: `${BASE[path] ?? ''}// changed\n` });

test('REQ-GATE-103 keel.json testScope "full" gives the full suite (trigger config)', () => {
  assert.deepEqual(scope({ keel: { testScope: 'full' }, change: bump('src/a.js') }), { mode: 'full', trigger: 'config' });
});

test('REQ-GATE-103 no testFilesCommand gives the full suite (trigger no-files-command)', () => {
  const r = scope({ keel: { testFilesCommand: null }, change: bump('src/a.js') });
  assert.deepEqual(r, { mode: 'full', trigger: 'no-files-command' });
});

test('REQ-GATE-103 a test command whose package.json script chains commands gives the full suite', () => {
  const keel = { checks: { test: 'npm test' }, testCommand: 'npm test' };
  const pkg = (test) => ({ 'package.json': JSON.stringify({ type: 'module', scripts: { test } }) });
  const chained = scope({ keel, base: pkg('vitest run && next build'), change: bump('src/a.js') });
  assert.deepEqual(chained, { mode: 'full', trigger: 'chained-test-command' });
  const plain = scope({ keel, base: pkg('PATH="$PWD/x:$PATH" node --test test/*.test.js'), change: bump('src/a.js') });
  assert.deepEqual(plain, { mode: 'affected', files: ['test/b.test.js'] });
  // A pre hook the script runs counts; a `;` inside quotes does not.
  const hook = { 'package.json': JSON.stringify({ scripts: { test: 'node --test', pretest: 'a || b' } }) };
  assert.equal(scope({ keel, base: hook, change: bump('src/a.js') }).trigger, 'chained-test-command');
  const quoted = { testCommand: `node -e 'a; b' --test\t"x && y"` };
  assert.equal(scope({ keel: quoted, change: bump('src/a.js') }).mode, 'affected');
  assert.equal(scope({ keel: { testCommand: 'node --test\nnode x' }, change: bump('src/a.js') }).trigger, 'chained-test-command');
  assert.equal(scope({ keel: { testCommand: 'node --test; echo' }, change: bump('src/a.js') }).trigger, 'chained-test-command');
});

test('REQ-GATE-103 a chained test command is no trigger when keel.json sets testScope "affected"', () => {
  const r = scope({ keel: { testCommand: 'node --test && echo done', testScope: 'affected' }, change: bump('src/a.js') });
  assert.deepEqual(r, { mode: 'affected', files: ['test/b.test.js'] });
});

test('REQ-GATE-103 a card with testScope: full gives the full suite (trigger card)', () => {
  const card = parseCard('# BUI-2: x\nkind: feature\nsize: S\n\n```keel\ntestScope: full\n```\n', 'card.md');
  assert.deepEqual(scope({ card, change: bump('src/a.js') }), { mode: 'full', trigger: 'card' });
});

test('REQ-GATE-103 card prose that asks for the full suite, without the field, changes nothing', () => {
  const card = parseCard('# BUI-3: x\nkind: feature\nsize: S\n\n## Notes\n\nPlease run the full suite. testScope full\n', 'card.md');
  assert.deepEqual(scope({ card, change: bump('src/a.js') }), { mode: 'affected', files: ['test/b.test.js'] });
});

test('REQ-GATE-103 more changed paths than fullSuiteOverFiles gives the full suite, a rename counting twice', () => {
  const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`docs/n${i}.md`, `${i}\n`]));
  assert.deepEqual(scope({ change: many }), { mode: 'full', trigger: 'too-many-paths' });
  const fifty = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`docs/n${i}.md`, `${i}\n`]));
  assert.deepEqual(scope({ change: fifty }), { mode: 'affected', files: [] });
  const rename = { 'docs/NOTES.md': null, 'docs/NOTES2.md': BASE['docs/NOTES.md'] };
  assert.deepEqual(scope({ keel: { fullSuiteOverFiles: 1 }, change: rename }), { mode: 'full', trigger: 'too-many-paths' });
  assert.deepEqual(scope({ keel: { fullSuiteOverFiles: 2 }, change: rename }), { mode: 'affected', files: [] });
});

test('REQ-GATE-103 a changed lockfile gives the full suite (trigger full-suite-path) and names it', () => {
  const r = scope({ change: { 'package-lock.json': '{}\n' } });
  assert.deepEqual(r, { mode: 'full', trigger: 'full-suite-path', path: 'package-lock.json' });
  const own = scope({ keel: { fullSuitePaths: ['deps/**'] }, change: { 'deps/x.txt': 'x\n', 'package-lock.json': '{}\n' } });
  assert.deepEqual(own, { mode: 'full', trigger: 'full-suite-path', path: 'deps/x.txt' });
});

test('REQ-GATE-103 a changed keel.json gives the full suite (trigger verification-path)', () => {
  const r = scope({ change: { 'keel.json': JSON.stringify({ ...KEEL, review: false }) } });
  assert.deepEqual(r, { mode: 'full', trigger: 'verification-path', path: 'keel.json' });
});

test('REQ-GATE-103 the triggers hold in their order, whatever the order of the paths', () => {
  const r = scope({ change: { 'keel.json': JSON.stringify({ ...KEEL, review: false }), 'package-lock.json': '{}\n' } });
  assert.deepEqual(r, { mode: 'full', trigger: 'full-suite-path', path: 'package-lock.json' });
  const support = scope({ change: { ...bump('test/helpers.js'), ...bump('src/app.py') } });
  assert.deepEqual(support, { mode: 'full', trigger: 'test-support', path: 'test/helpers.js' });
});

test('REQ-GATE-103 a changed runner file a gate command runs gives the full suite (trigger runner-file)', () => {
  const keel = { checks: { test: KEEL.testCommand, lint: 'node scripts/lint.mjs' } };
  const r = scope({ keel, base: { 'scripts/lint.mjs': '1;\n' }, change: { 'scripts/lint.mjs': '2;\n' } });
  assert.deepEqual(r, { mode: 'full', trigger: 'runner-file', path: 'scripts/lint.mjs' });
});

test('REQ-GATE-103 a changed test helper gives the full suite (trigger test-support)', () => {
  const r = scope({ change: bump('test/helpers.js') });
  assert.deepEqual(r, { mode: 'full', trigger: 'test-support', path: 'test/helpers.js' });
});

test('REQ-GATE-103 a changed file of a language with no reference scan gives the full suite', () => {
  const r = scope({ change: bump('src/app.py') });
  assert.deepEqual(r, { mode: 'full', trigger: 'no-dependency-info', path: 'src/app.py' });
});

test('REQ-GATE-103 a changed source file that no test reaches gives the full suite (trigger untested)', () => {
  assert.deepEqual(scope({ change: bump('src/orphan.js') }), { mode: 'full', trigger: 'untested', path: 'src/orphan.js' });
  // A test deleted on head no longer reaches what it imported.
  const gone = scope({ change: { 'test/c.test.js': null, ...bump('src/c.js') } });
  assert.deepEqual(gone, { mode: 'full', trigger: 'untested', path: 'src/c.js' });
});

test('REQ-GATE-103 testScope "runner" gives the runner scope with the count of changed paths', () => {
  assert.deepEqual(scope({ keel: { testScope: 'runner' }, change: bump('src/a.js') }), { mode: 'runner', paths: 1 });
  const lock = scope({ keel: { testScope: 'runner' }, change: { 'package-lock.json': '{}\n' } });
  assert.deepEqual(lock, { mode: 'full', trigger: 'full-suite-path', path: 'package-lock.json' });
});

test('REQ-GATE-104 a change reaches the tests whose import closure on base reaches it, and only those', () => {
  assert.deepEqual(scope({ change: bump('src/a.js') }), { mode: 'affected', files: ['test/b.test.js'] });
  assert.deepEqual(scope({ change: bump('src/c.js') }), { mode: 'affected', files: ['test/c.test.js'] });
});

test('REQ-GATE-104 a file named in a test reaches it; a doc no test names needs no test', () => {
  assert.deepEqual(scope({ change: bump('scripts/run.sh') }), { mode: 'affected', files: ['test/d.test.js'] });
  assert.deepEqual(scope({ change: bump('docs/DESIGN.md') }), { mode: 'affected', files: ['test/e.test.js'] });
  assert.deepEqual(scope({ change: bump('docs/NOTES.md') }), { mode: 'affected', files: [] });
});

test('REQ-GATE-104 an alias import (@/, #) reaches the tracked file it is a suffix of', () => {
  assert.deepEqual(scope({ change: bump('src/lib/x.ts') }), { mode: 'affected', files: ['test/x.test.js'] });
  assert.deepEqual(scope({ change: bump('src/lib/y.ts') }), { mode: 'affected', files: ['test/y.test.js'] });
});

test('REQ-GATE-104 require(), import(), re-exports, and index files resolve as references', () => {
  assert.deepEqual(scope({ change: bump('src/pkg/index.js') }), { mode: 'affected', files: ['test/idx.test.js'] });
  assert.deepEqual(scope({ change: bump('src/r2.js') }), { mode: 'affected', files: ['test/req.test.cjs'] });
  assert.deepEqual(scope({ change: bump('src/dyn.js') }), { mode: 'affected', files: ['test/dyn.test.js'] });
});

test('REQ-GATE-104 the closure is read on base, so a head that drops an import still runs the test', () => {
  const change = { 'src/b.js': 'export const b = 2;\n', ...bump('src/a.js') };
  assert.deepEqual(scope({ change }), { mode: 'affected', files: ['test/b.test.js'] });
});

test('REQ-GATE-104 new and modified test files are in scope; deleted ones are left out', () => {
  const added = { 'test/new.test.js': "import '../src/c.js';\n" };
  assert.deepEqual(scope({ change: added }), { mode: 'affected', files: ['test/new.test.js'] });
  assert.deepEqual(scope({ change: bump('test/c.test.js') }), { mode: 'affected', files: ['test/c.test.js'] });
  const dropped = scope({ change: { 'test/c.test.js': null, ...bump('src/a.js') } });
  assert.deepEqual(dropped, { mode: 'affected', files: ['test/b.test.js'] });
});

test('REQ-GATE-104 regressionTests are in every affected result', () => {
  const keel = { regressionTests: ['test/smoke.test.js'] };
  assert.deepEqual(scope({ keel, change: bump('src/a.js') }), { mode: 'affected', files: ['test/b.test.js', 'test/smoke.test.js'] });
  assert.deepEqual(scope({ keel, change: bump('docs/NOTES.md') }), { mode: 'affected', files: ['test/smoke.test.js'] });
  // Read on head: a regression test the change adds is in scope, one it deletes is not.
  const added = scope({ keel: { regressionTests: ['test/smoke*.test.js'] }, change: { 'test/smoke2.test.js': '1;\n' } });
  assert.deepEqual(added, { mode: 'affected', files: ['test/smoke.test.js', 'test/smoke2.test.js'] });
  const deleted = scope({ keel, change: { 'test/smoke.test.js': null } });
  assert.deepEqual(deleted, { mode: 'affected', files: [] });
});

test('REQ-GATE-104 testScope "affected" in keel.json gives the same affected result', () => {
  assert.deepEqual(scope({ keel: { testScope: 'affected' }, change: bump('src/a.js') }), { mode: 'affected', files: ['test/b.test.js'] });
});

test('REQ-GATE-104 the changed set is the one from the merge base, not a diff against a base that moved on', () => {
  // The base moved on after the branch left it: ctx.changed is from..head, and base holds the closure.
  const { dir, base: from } = fixtureRepo({ ...BASE, 'keel.json': JSON.stringify(KEEL) });
  g(dir, 'checkout', '-q', '-b', 'feature');
  const head = commit(dir, bump('src/a.js'));
  g(dir, 'checkout', '-q', 'main');
  const base = commit(dir, bump('src/c.js'));
  const config = loadConfig(dir, base);
  const r = testScope({ repo: dir, from, base, head, config, card: PLAIN_CARD, changed: changedFiles(from, head, dir) });
  assert.deepEqual(r, { mode: 'affected', files: ['test/b.test.js'] });
});
