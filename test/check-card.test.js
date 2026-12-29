import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { checkCard, missingOnBase } from '../src/check-card.js';
import { DEFAULTS, parseCard } from '../src/config.js';
import { cardFromIssue } from '../src/linear.js';
import { poll } from '../src/poll.js';
import { outOfCardScope } from '../src/scan.js';
import { UsageError } from '../src/usage.js';
import { REGRESSION_TEST, commit, fixtureRepo, tmp } from './helpers.js';

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

function keel(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env } });
}

/** A card file outside the repo, as the cards skill drafts one. */
function cardFile(text) {
  const file = join(tmp('keel-card-'), 'BUI-9.md');
  writeFileSync(file, text);
  return file;
}

const card = (paths, body = '- REQ-1: When add runs, it shall add.') =>
  `# BUI-9: add numbers\nkind: bug\nsize: S\npaths: ${paths}\n\n## Requirements\n\n${body}\n`;

test('REQ-CARD-7 check-card lists each unmarked missing path with the fix and exits 1', () => {
  const { dir } = fixtureRepo();
  const file = cardFile(card('src/add.js, ./src/gone.js, src/fresh.js (new), src/**'));
  const r = keel(['check-card', file, '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /src\/gone\.js/);
  assert.ok(r.stderr.includes('mark it `src/gone.js (new)`'), r.stderr);
  assert.doesNotMatch(r.stderr, /src\/fresh\.js/, 'a path marked new is not listed');
  assert.doesNotMatch(r.stderr, /src\/add\.js/, 'a path on base is not listed');
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
});

test('REQ-CARD-7 check-card lists every unmarked missing path, one line each', () => {
  const { dir } = fixtureRepo();
  const file = cardFile(card('lib/a.js, lib/b.js'));
  const r = keel(['check-card', file, '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes('mark it `lib/a.js (new)`'), r.stderr);
  assert.ok(r.stderr.includes('mark it `lib/b.js (new)`'), r.stderr);
});

test('REQ-CARD-7 check-card keeps the trailing slash of a new folder in its hint, and following the hint passes scope (BUI-2651)', () => {
  const { dir } = fixtureRepo();
  const r = keel(['check-card', cardFile(card('src/add.js, shared/')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 1, r.stderr);
  const hint = /mark it `([^`]+)`/.exec(r.stderr);
  assert.equal(hint?.[1], 'shared/ (new)', r.stderr);
  const fixed = parseCard(card(`src/add.js, ${hint[1]}`));
  assert.deepEqual(outOfCardScope(['shared/test-waits.mjs'], fixed), []);
  const again = keel(['check-card', cardFile(card(`src/add.js, ${hint[1]}`)), '--repo', dir, '--base', 'HEAD']);
  assert.equal(again.status, 0, again.stderr);
});

test('REQ-CARD-8 check-card prints one passing line and exits 0 when every exact path is on base or marked new', () => {
  const { dir } = fixtureRepo();
  const file = cardFile(card('src/add.js, src/fresh.js (new), test/add.test.js, lib/**', 'Put it in the new file `test/add.test.js`.'));
  const r = keel(['check-card', file, '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stderr.trimEnd().split('\n');
  assert.equal(lines.length, 1, r.stderr);
  assert.match(lines[0], /^keel: check-card BUI-9: pass/);
});

test('REQ-CARD-8 check-card defaults its base to HEAD when origin has no default branch', () => {
  const { dir } = fixtureRepo();
  const r = keel(['check-card', cardFile(card('src/add.js')), '--repo', dir]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /pass/);
});

test('REQ-CARD-8 check-card with a base that is not a commit is a usage error, not a pass', () => {
  const { dir } = fixtureRepo();
  const r = keel(['check-card', cardFile(card('src/fresh.js (new)')), '--repo', dir, '--base', 'no-such-ref']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--base no-such-ref/);
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
});

test('REQ-CARD-9 check-card prints the parser message and exits 1 without reading git', () => {
  const notGit = tmp('keel-not-git-'); // any git read here would fail: the parse error must come first
  const cases = [
    ['# BUI-9: t\nkind: bug\nsize: S\npaths: src/a.js\nallowEdits: test/a.test.js (new)\n\n## Requirements\n\nx\n', /allowEdits/],
    ['# BUI-9: t\nkind: rewrite\nsize: S\n', /kind "rewrite"/],
  ];
  for (const [text, reason] of cases) {
    const file = cardFile(text);
    const r = keel(['check-card', file, '--repo', notGit, '--base', 'HEAD']);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, reason);
    assert.doesNotMatch(r.stderr, /git |not a git|\n\s+at /, r.stderr);
  }
});

test('REQ-CARD-9 a missing card file is reported in one line with exit 1', () => {
  const { dir } = fixtureRepo();
  const file = join(tmp('keel-card-'), 'missing.md');
  const r = keel(['check-card', file, '--repo', dir]);
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(file), r.stderr);
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
});

test('REQ-CARD-7 check-card with no argument is a usage error', () => {
  const { dir } = fixtureRepo();
  const r = keel(['check-card', '--repo', dir]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /check-card needs a card file or an issue ID/);
});

const issue = (id, description) => ({ id, title: id, description, priority: 1, createdAt: '2026-10-01', labels: ['Bug'], estimate: 2 });
const keelBlock = (paths, body = '- REQ-1: When add runs, it shall add.') => `${body}\n\n\`\`\`keel\npaths: ${paths}\n\`\`\``;

test('REQ-CARD-7 check-card on an issue ID reads the issue from Linear and reports its missing paths', async () => {
  const { dir } = fixtureRepo();
  const lines = [];
  const issues = async () => [issue('BUI-7', keelBlock('src/add.js, lib/gone.js, lib/fresh.js (new)'))];
  const status = await checkCard({ repo: dir, base: 'HEAD', target: 'BUI-7', issues, log: (m) => lines.push(m) });
  assert.equal(status, 1);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(lines[0].includes('mark it `lib/gone.js (new)`'), lines[0]);
});

test('REQ-CARD-9 check-card on an issue that does not map to a card prints why and exits 1', async () => {
  const { dir } = fixtureRepo();
  const lines = [];
  const issues = async () => [issue('BUI-7', null), issue('BUI-8', keelBlock('src/add.js\nallowEdits: test/a.test.js (new)'))];
  assert.equal(await checkCard({ repo: dir, base: 'HEAD', target: 'BUI-7', issues, log: (m) => lines.push(m) }), 1);
  assert.match(lines.join('\n'), /no description/);
  lines.length = 0;
  assert.equal(await checkCard({ repo: dir, base: 'HEAD', target: 'BUI-8', issues, log: (m) => lines.push(m) }), 1);
  assert.match(lines.join('\n'), /BUI-8.*allowEdits/);
});

test('REQ-CARD-9 check-card on an issue whose keel block holds a YAML list prints the parser message without reading git', async () => {
  const notGit = tmp('keel-not-git-');
  const lines = [];
  const description = '- REQ-1: When add runs, it shall add.\n\n```keel\npaths:\n- src/add.js\n```';
  const issues = async () => [issue('BUI-6', description)];
  assert.equal(await checkCard({ repo: notGit, base: 'HEAD', target: 'BUI-6', issues, log: (m) => lines.push(m) }), 1);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /BUI-6.*YAML list is not read/);
});

test('REQ-CARD-7 check-card on an issue ID that is not an open issue of the project is a usage error', async () => {
  const { dir } = fixtureRepo();
  await assert.rejects(
    checkCard({ repo: dir, base: 'HEAD', target: 'BUI-404', issues: async () => [], log: () => {} }),
    (e) => e instanceof UsageError && /BUI-404 is not an open issue/.test(e.message),
  );
});

test('REQ-CARD-10 check-card and keel poll report the same missing paths for the same card and base', async () => {
  const { dir } = fixtureRepo();
  const paths = 'src/add.js, ./lib/gone.js, docs/gone.md/, lib/fresh.js (new), src/**, test/a.test.js';
  const one = issue('BUI-5', keelBlock(paths, '- REQ-1: When add runs, it shall add. Put it in the new file `test/a.test.js`.'));
  const fake = {
    listIssues: async () => [one],
    comment: async () => {},
    review: async () => {},
    stateType: async () => 'started',
    createIssue: async () => assert.fail('no follow-ups'),
  };
  const results = await poll({
    repo: dir,
    project: 'p',
    client: fake,
    config: { ...DEFAULTS },
    runFn: () => assert.fail('a card with a missing path is not built'),
    issue: 'BUI-5',
  });
  const polled = results.find((r) => r.issue === 'BUI-5');
  assert.equal(polled.outcome, 'deferred');
  assert.deepEqual(missingOnBase(dir, 'HEAD', cardFromIssue(one)).missing, polled.detail.missing);
  const lines = [];
  assert.equal(await checkCard({ repo: dir, base: 'HEAD', target: 'BUI-5', issues: async () => [one], log: (m) => lines.push(m) }), 1);
  assert.deepEqual(polled.detail.missing, ['lib/gone.js', 'docs/gone.md']);
  // A folder item keeps its trailing slash in the hint (BUI-2651), so the mark it gives still names a folder.
  for (const hint of ['lib/gone.js (new)', 'docs/gone.md/ (new)'])
    assert.ok(
      lines.some((l) => l.includes(`mark it \`${hint}\``)),
      lines.join('\n'),
    );
  assert.equal(lines.length, polled.detail.missing.length);
});

// retire-runway BUI-1939 (2026-11-16): a card without docs/traceability.json in paths built a new test and stopped as blocked.
test('REQ-CARD-11 check-card fails a bug or feature card whose paths miss a traceability file on base', () => {
  const { dir } = fixtureRepo();
  commit(dir, { 'docs/traceability.json': '{}\n', 'docs/TRACEABILITY.md': '# T\n' }, 'traceability');
  const miss = keel(['check-card', cardFile(card('src/add.js, docs/traceability.json')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(miss.status, 1, miss.stderr);
  assert.ok(miss.stderr.includes('docs/TRACEABILITY.md is a traceability file'), miss.stderr);
  assert.ok(!miss.stderr.includes('docs/traceability.json is a traceability file'), miss.stderr);
  const ok = keel(['check-card', cardFile(card('src/add.js, docs/**')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(ok.status, 0, ok.stderr);
  const docs = keel(['check-card', cardFile(card('src/add.js').replace('kind: bug', 'kind: chore')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(docs.status, 0, docs.stderr);
  const open = keel(['check-card', cardFile(card('').replace('paths: \n', '')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(open.status, 0, `no paths leaves scope off, so the card can edit the file: ${open.stderr}`);
});

test('REQ-CARD-11 check-card ignores traceability files a repo does not have', () => {
  const { dir } = fixtureRepo();
  const r = keel(['check-card', cardFile(card('src/add.js')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 0, r.stderr);
});

// jobrecon BUI-1942 (2026-11-16): a bug card whose only test path was an existing, locked test file built a fix and a
// new test file, failed scope on the new file, and stopped as blocked.
test('REQ-CARD-12 check-card fails a bug or feature card whose test paths are all locked files on base', () => {
  const { dir } = fixtureRepo();
  commit(dir, { 'test/add.test.js': 'export {};\n' }, 'test');
  const locked = keel(['check-card', cardFile(card('src/add.js, test/add.test.js')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(locked.status, 1, locked.stderr);
  assert.ok(locked.stderr.includes('locked (test/add.test.js)'), locked.stderr);
  assert.ok(locked.stderr.includes('(new)'), locked.stderr);
  for (const paths of ['src/add.js, test/add.test.js, test/fix.test.js (new)', 'src/add.js, test/**', 'src/add.js, test/', 'src/add.js'])
    assert.equal(keel(['check-card', cardFile(card(paths)), '--repo', dir, '--base', 'HEAD']).status, 0, paths);
  const allowed = card('src/add.js, test/add.test.js').replace('paths:', 'allowEdits: test/add.test.js\npaths:');
  assert.equal(keel(['check-card', cardFile(allowed), '--repo', dir, '--base', 'HEAD']).status, 0, 'allowEdits opens the file');
  const chore = card('src/add.js, test/add.test.js').replace('kind: bug', 'kind: chore');
  assert.equal(keel(['check-card', cardFile(chore), '--repo', dir, '--base', 'HEAD']).status, 0, 'chore cards need no regression test');
  commit(dir, { 'keel.json': JSON.stringify({ testFilesCommand: 'node --test {files}' }) }, 'provable');
  const provable = keel(['check-card', cardFile(card('src/add.js, test/add.test.js')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(provable.status, 0, `the gate can prove an edit of the existing test (REQ-GATE-44): ${provable.stderr}`);
  commit(dir, { 'keel.json': JSON.stringify({ testFilesCommand: 'node --test {files}', approveAllowEdits: false }) }, 'off');
  assert.equal(keel(['check-card', cardFile(card('src/add.js, test/add.test.js')), '--repo', dir, '--base', 'HEAD']).status, 1);
});

// BUI-2252 (2026-11-28): `locked existing-test-changed` rose from 3 to 28 cards in 14 days (`keel report --recur`): cards
// changed a source file whose existing test asserts the old behavior, and allowEdits did not name that test.
test('REQ-CARD-20 warns on an importing test file missing from allowEdits', () => {
  const { dir } = fixtureRepo();
  commit(
    dir,
    {
      ...REGRESSION_TEST,
      'test/extless.test.ts': "import { add } from '../src/add';\n",
      'test/names.test.js': "const fixture = 'src/add.js';\nexport { fixture };\n",
      'test/other.test.js': "import { addition } from '../src/addition.js';\n",
      'src/addition.js': 'export const addition = 1;\n',
      'app/calc.py': 'def add(a, b):\n    return a + b\n',
      'tests/test_calc.py': 'from app.calc import add\n\ndef test_add():\n    assert add(1, 2) == 3\n',
      'tests/test_dot.py': 'import app.calc as calc\n',
    },
    'tests that import the source',
  );
  const r = keel(['check-card', cardFile(card('src/add.js, app/calc.py, test/fix.test.js (new)')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 0, `a warning does not fail the card: ${r.stderr}`);
  for (const [t, s] of [
    ['test/add.test.js', 'src/add.js'],
    ['test/extless.test.ts', 'src/add.js'],
    ['tests/test_calc.py', 'app/calc.py'],
    ['tests/test_dot.py', 'app/calc.py'],
  ])
    assert.ok(r.stderr.includes(`check-card BUI-9: warning: ${t} imports ${s}; it likely needs allowEdits`), `${t}: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /names\.test\.js/, 'a path in a string is not an import');
  assert.doesNotMatch(r.stderr, /other\.test\.js/, 'an import of another file with the same prefix is not an import of it');
  assert.doesNotMatch(r.stderr, /basic\.test\.js/, 'a test that does not import the source is not listed');
  assert.match(r.stderr.trimEnd().split('\n').at(-1), /check-card BUI-9: pass/, 'the passing line stays last');

  const allowed = card('src/add.js, app/calc.py').replace('paths:', 'allowEdits: test/add.test.js, test/extless.test.ts, tests/**\npaths:');
  const quiet = keel(['check-card', cardFile(allowed), '--repo', dir, '--base', 'HEAD']);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stderr, /warning/, 'allowEdits names each importing test');

  const testOnly = keel(['check-card', cardFile(card('test/add.test.js, src/**')), '--repo', dir, '--base', 'HEAD']);
  assert.doesNotMatch(testOnly.stderr, /warning/, 'a test file or a glob in paths is not a source file');

  const missing = keel(['check-card', cardFile(card('src/add.js, lib/gone.js')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(missing.status, 1, 'a warning leaves the exit of a failing card unchanged');
  assert.ok(missing.stderr.includes('warning: test/add.test.js imports src/add.js'), missing.stderr);
});

test('REQ-CARD-20 check-card names a test that imports a directory index', () => {
  const { dir } = fixtureRepo();
  commit(dir, { 'src/lib/index.ts': 'export const x = 1;\n', 'test/lib.test.ts': 'import { x } from "../src/lib";\n' }, 'index');
  const r = keel(['check-card', cardFile(card('src/lib/index.ts')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.includes('warning: test/lib.test.ts imports src/lib/index.ts'), r.stderr);
});

// BUI-2252: `locked package-scripts-changed` rose from 3 to 20 cards in 14 days; the cards asked for a script change and
// left package.json out of allowEdits.
test('REQ-CARD-21 warns when a script requirement lacks package.json in allowEdits', () => {
  const { dir } = fixtureRepo();
  for (const body of [
    '- REQ-1: When `npm run build` runs, the build script shall emit dist/.',
    '- REQ-1: When CI runs, it shall run the new check.',
    '- REQ-1: When the test command runs, it shall include the new file.',
    '- REQ-1: When the build command runs, it shall stop on a warning.',
  ]) {
    const r = keel(['check-card', cardFile(card('src/add.js', body)), '--repo', dir, '--base', 'HEAD']);
    assert.equal(r.status, 0, `a warning does not fail the card: ${r.stderr}`);
    assert.ok(
      r.stderr.includes('check-card BUI-9: warning: the requirements mention a script, CI, build or test command; package.json is locked'),
      `${body}: ${r.stderr}`,
    );
    assert.ok(r.stderr.includes('it likely needs allowEdits'), r.stderr);
    const allowed = card('src/add.js', body).replace('paths:', 'allowEdits: package.json\npaths:');
    assert.doesNotMatch(keel(['check-card', cardFile(allowed), '--repo', dir, '--base', 'HEAD']).stderr, /warning/, body);
  }
  for (const body of [
    '- REQ-1: When add runs in JavaScript or TypeScript, it shall add; its description says so.',
    '- REQ-1: When a user tests the page, it shall show the sum.',
    '- REQ-1: When the ci field is set, it shall add.',
  ])
    assert.doesNotMatch(keel(['check-card', cardFile(card('src/add.js', body)), '--repo', dir, '--base', 'HEAD']).stderr, /warning/, body);

  const rootCauseOnly =
    '# BUI-9: add numbers\nkind: bug\nsize: S\npaths: src/add.js\n\n## Root cause\n\nCI ran the old script.\n\n## Requirements\n\n- REQ-1: When add runs, it shall add.\n';
  assert.doesNotMatch(
    keel(['check-card', cardFile(rootCauseOnly), '--repo', dir, '--base', 'HEAD']).stderr,
    /warning/,
    'only the requirements are read',
  );

  const named = keel([
    'check-card',
    cardFile(card('src/add.js, package.json', '- REQ-1: The test script shall run.')),
    '--repo',
    dir,
    '--base',
    'HEAD',
  ]);
  assert.equal(named.status, 1, 'REQ-CARD-16 still fails a card that names package.json');
  assert.equal(named.stderr.match(/package\.json/g).length, 1, `package.json is reported once: ${named.stderr}`);
});

test('REQ-CARD-21 check-card names a runner file the base commands run, and no package.json a repo lacks', () => {
  const { dir } = fixtureRepo();
  commit(
    dir,
    {
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node scripts/run-tests.js' } }),
      'scripts/run-tests.js': 'export {};\n',
      'keel.json': JSON.stringify({ testCommand: 'npm test' }),
    },
    'runner',
  );
  const body = '- REQ-1: When the test script runs, it shall list each file.';
  const r = keel(['check-card', cardFile(card('src/add.js', body)), '--repo', dir, '--base', 'HEAD']);
  assert.ok(r.stderr.includes('; package.json is locked'), r.stderr);
  assert.ok(r.stderr.includes('; scripts/run-tests.js is locked'), r.stderr);

  const bare = tmp('keel-bare-');
  spawnSync('git', ['init', '-q', '-b', 'main', bare]);
  for (const kv of ['user.email=test@example.com', 'user.name=test', 'commit.gpgsign=false'])
    spawnSync('git', ['-C', bare, 'config', ...kv.split('=')]);
  commit(bare, { 'app/calc.py': 'x = 1\n' }, 'no package.json');
  const none = keel(['check-card', cardFile(card('app/calc.py', body)), '--repo', bare, '--base', 'HEAD']);
  assert.equal(none.status, 0, none.stderr);
  assert.doesNotMatch(none.stderr, /warning/, 'no locked runner config to name');
});

test('REQ-CARD-22 a clean card prints the same output as before', () => {
  const { dir, base } = fixtureRepo();
  const pass = keel(['check-card', cardFile(card('src/add.js, test/fix.test.js (new)')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(pass.status, 0);
  assert.equal(pass.stderr, `keel: check-card BUI-9: pass (every exact path is on base ${base.slice(0, 12)} or marked new)\n`);
  const fail = keel(['check-card', cardFile(card('src/add.js, lib/gone.js')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(fail.status, 1);
  assert.equal(
    fail.stderr,
    `keel: check-card BUI-9: lib/gone.js is not on base ${base.slice(0, 12)}; if the card creates it, mark it \`lib/gone.js (new)\` in paths; else merge its dependency first or fix the path\n`,
  );
});

test('REQ-CARD-21 check-card names a runner file in its own letter case', () => {
  const { dir } = fixtureRepo();
  commit(
    dir,
    {
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node scripts/RunTests.js' } }),
      'scripts/RunTests.js': 'export {};\n',
      'keel.json': JSON.stringify({ testCommand: 'npm test' }),
    },
    'runner in capitals',
  );
  const body = '- REQ-1: When the test script runs, it shall list each file.';
  const r = keel(['check-card', cardFile(card('src/add.js', body)), '--repo', dir, '--base', 'HEAD']);
  assert.ok(r.stderr.includes('; scripts/RunTests.js is locked (scripts or runner)'), r.stderr);
  assert.doesNotMatch(r.stderr, /scripts\/runtests\.js/, 'the folded name is not shown');
  const allowed = card('src/add.js', body).replace('paths:', 'allowEdits: package.json, scripts/RunTests.js\npaths:');
  assert.doesNotMatch(keel(['check-card', cardFile(allowed), '--repo', dir, '--base', 'HEAD']).stderr, /warning/);
});

test('REQ-CARD-22 a card with no exact path does not read keel.json for its warnings', () => {
  const { dir } = fixtureRepo();
  const base = commit(dir, { 'keel.json': '{ not json' }, 'broken policy').trim();
  const r = keel(['check-card', cardFile(card('src/**').replace('kind: bug', 'kind: chore')), '--repo', dir, '--base', 'HEAD']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, `keel: check-card BUI-9: pass (every exact path is on base ${base.slice(0, 12)} or marked new)\n`);
});
