// BUI-1637: the runner's recovery paths keep their state: a resumed session, a spaced dismissal path, hook-rejected
// leftovers, kept branches and worktrees, an approver outage, and a card-named held-out dir.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { readLedger } from '../src/ledger.js';
import { run } from '../src/run.js';
import { BUGGY, commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const RESULT = `console.log(JSON.stringify({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));`;
const fakeCalls = () =>
  existsSync(process.env.KEEL_FAKE_LOG)
    ? readFileSync(process.env.KEEL_FAKE_LOG, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];
const node = (model, source, family = 'claude') => ({ provider: 'exec', family, model, effort: 'low', command: ['node', '-e', source] });

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
});

test('REQ-RUN-33 a resumed pending-review run continues the session that built the kept head when the next tier is the same CLI', () => {
  const { dir } = fixtureRepo();
  const script = join(tmp('keel-script-'), 'modes.json');
  writeFileSync(script, JSON.stringify(['good', 'good', 'good']));
  const builder = { provider: 'exec', family: 'claude', model: 'weak', effort: 'low', command: ['node', FAKE, 'script', script] };
  const strong = { ...builder, model: 'strong', effort: 'high' };
  const reviewer = (src) => ({ provider: 'exec', family: 'codex', model: 'review', effort: 'high', command: ['node', '-e', src] });
  const down = reviewer("require('fs').readFileSync(0)"); // no verdict: unavailable (REQ-GATE-21)
  const blocks = reviewer("require('fs').readFileSync(0); console.log('FINDING high src/add.js:1 wrong'); console.log('VERDICT: block')");
  const card = parseCard('# BUI-9: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
  const config = (r) =>
    fixtureConfig({ review: true, reviewFallback: false, learnStart: false, maxAttempts: 2, tiers: [builder, strong, r] });
  const first = run({ repo: dir, card, config: config(down) });
  assert.equal(first.pendingReview, true, first.failure);
  assert.equal(readLedger().at(-1).session, 's1');
  run({ repo: dir, card, config: config(blocks) });
  const calls = fakeCalls();
  assert.equal(calls.length, 2, 'the kept head is gated, then one build');
  assert.equal(calls[1].env.model, 'strong');
  assert.equal(calls[1].env.resume, 's1', 'the build after the failed re-gate continues the kept head session');
  const resumed = readLedger().find((r) => r.resumed);
  assert.equal(resumed.session, 's1', 'the resumed row keeps the session, so a second wait still resumes it');
  assert.equal(readLedger().at(-1).continued, true);
});

test('REQ-RUN-38 a KEEL_DISMISS line on a path with spaces records the whole path, and a later `:<n>` in the reason stays in it', () => {
  const { dir } = fixtureRepo();
  const scripts = tmp('keel-scripts-');
  const count = join(scripts, 'n');
  // Call 1 fixes add with a regression test; call 2 is the findings turn, which dismisses both notes.
  const builder = node(
    'b',
    `const fs = require('fs');
fs.readFileSync(0);
const n = fs.existsSync(${JSON.stringify(count)}) ? Number(fs.readFileSync(${JSON.stringify(count)}, 'utf8')) : 0;
fs.writeFileSync(${JSON.stringify(count)}, String(n + 1));
if (n === 0) {
  fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
  fs.mkdirSync('test', { recursive: true });
  fs.writeFileSync('test/add.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(2, 3), 5);\\n");
  console.log('done');
} else {
  console.log('KEEL_DISMISS docs/quality gate.md:3 the doc is generated');
  console.log('KEEL_DISMISS src/add.js:1 covered by test/add.test.js:3 already');
}
console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5 }, session_id: 's' + (n + 1) }));`,
  );
  const reviews = join(scripts, 'reviews');
  const reviewer = node(
    'r',
    `const fs = require('fs');
fs.readFileSync(0);
const n = fs.existsSync(${JSON.stringify(reviews)}) ? Number(fs.readFileSync(${JSON.stringify(reviews)}, 'utf8')) : 0;
fs.writeFileSync(${JSON.stringify(reviews)}, String(n + 1));
console.log(n === 0 ? 'FINDING low docs/quality gate.md:3 stale\\nFINDING low src/add.js:1 untested\\nVERDICT: pass' : 'VERDICT: pass');`,
    'codex',
  );
  const card = parseCard('# T-50: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
  const r = run({ repo: dir, card, config: fixtureConfig({ review: true, learnStart: false, tiers: [builder, reviewer] }) });
  assert.equal(r.pass, true, r.failure);
  const turn = readLedger().find((row) => row.role === 'fix-findings');
  assert.deepEqual(turn.dismissed, [
    { path: 'docs/quality gate.md', line: 3, reason: 'the doc is generated' },
    { path: 'src/add.js', line: 1, reason: 'covered by test/add.test.js:3 already' },
  ]);
});

// A blocked run keeps its worktree with a leftovers commit (REQ-RUN-44).
const blocker = node(
  'blocker',
  `const fs = require('fs'); fs.readFileSync(0); fs.writeFileSync('half.txt', 'half\\n'); fs.writeFileSync('KEEL_BLOCKED', 'needs a decision\\n'); ${RESULT}`,
  'exec',
);
const good = { provider: 'exec', family: 'exec', model: 'good', effort: 'low', command: ['node', FAKE, 'good'] };
const card48 = () => parseCard('# T-48: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const runWith = (dir, tier, log = () => {}) =>
  run({ repo: dir, card: card48(), config: fixtureConfig({ tiers: [tier], learnStart: false, maxAttempts: 1 }), log });

test('REQ-RUN-48 a retry whose kept worktree was removed by hand deletes the left branch of Keel work and builds', () => {
  const { dir } = fixtureRepo();
  const blocked = runWith(dir, blocker);
  g(dir, 'worktree', 'remove', '--force', blocked.worktree);
  const lines = [];
  const second = runWith(dir, good, (l) => lines.push(l));
  assert.equal(second.pass, true, second.failure);
  assert.ok(
    lines.some((l) => l.startsWith('deleted branch keel/T-48 of an earlier run')),
    lines.join('\n'),
  );
});

test('REQ-RUN-48 a left branch with a commit Keel did not make stops the retry and names the branch', () => {
  const { dir } = fixtureRepo();
  const blocked = runWith(dir, blocker);
  g(dir, 'worktree', 'remove', '--force', blocked.worktree);
  g(dir, 'checkout', '-q', 'keel/T-48');
  const human = commit(dir, { 'mine.txt': 'mine\n' }, 'my own work');
  g(dir, 'checkout', '-q', 'main');
  assert.throws(() => runWith(dir, good), /branch keel\/T-48 exists without its worktree and holds work Keel did not make/);
  assert.equal(g(dir, 'rev-parse', 'keel/T-48'), human, 'the branch is kept');
});

test('REQ-RUN-48 a kept worktree whose only commit is a leftovers commit is replaced even when no ledger row survived', () => {
  const { dir } = fixtureRepo();
  const blocked = runWith(dir, blocker);
  writeFileSync(join(process.env.KEEL_STATE_DIR, 'ledger.jsonl'), ''); // a run killed before its row was written
  const lines = [];
  const second = runWith(dir, good, (l) => lines.push(l));
  assert.equal(second.pass, true, second.failure);
  assert.ok(lines.includes(`removed kept worktree ${blocked.worktree} of an earlier blocked run`), lines.join('\n'));
});

test('REQ-RUN-48 a kept worktree whose commit the worker made itself, and Keel gated, is replaced on retry', () => {
  const { dir } = fixtureRepo();
  // A worker that commits its fix itself; with no regression test the gate fails (red proof), and the run stops.
  const committer = node(
    'committer',
    `const fs = require('fs'); fs.readFileSync(0); fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
require('child_process').execSync('git add -A && git commit -q -m "wip: my fix"'); ${RESULT}`,
    'exec',
  );
  const first = runWith(dir, committer);
  assert.equal(first.stopped, 'max-attempts', first.failure);
  assert.equal(g(first.worktree, 'log', '-1', '--format=%s'), 'wip: my fix');
  const lines = [];
  const second = runWith(dir, good, (l) => lines.push(l));
  assert.equal(second.pass, true, second.failure);
  assert.ok(lines.includes(`removed kept worktree ${first.worktree} of an earlier blocked run`), lines.join('\n'));
});

test('REQ-RUN-48 an ignored file a person put in a kept worktree after the run keeps it; one the run made does not', () => {
  for (const later of [true, false]) {
    process.env.KEEL_STATE_DIR = tmp('keel-state-');
    const { dir } = fixtureRepo({ ...BUGGY, '.gitignore': '*.local\n' });
    const blocked = runWith(dir, blocker);
    const notes = join(blocked.worktree, 'notes.local');
    writeFileSync(notes, 'my notes\n');
    const at = Date.parse(readLedger().at(-1).at) / 1000 + (later ? 60 : -3600);
    utimesSync(notes, at, at);
    if (later) {
      assert.throws(() => runWith(dir, good), /worktree exists/);
      assert.equal(readFileSync(notes, 'utf8'), 'my notes\n', 'the person’s file is kept');
    } else assert.equal(runWith(dir, good).pass, true, 'a file older than the run’s last row is the run’s own');
  }
});

test('REQ-GATE-44 a test-edit approver out of quota stops the run as review-unavailable instead of escalating the builder', () => {
  const HEAD = ["import assert from 'node:assert';", "import { it } from 'node:test';", "import { add } from '../src/add.js';"];
  const testFile = (sum) =>
    `${[...HEAD, "it('adds', () => {", `  assert.strictEqual(add(5, 3), ${sum});`, '  assert.ok(add(0, 0) === 0);', '});'].join('\n')}\n`;
  const { dir } = fixtureRepo({ 'src/add.js': 'export const add = (a, b) => a - b;\n', 'test/add.test.js': testFile(2) });
  const edit = (model) =>
    node(
      model,
      `const fs = require('fs'); fs.readFileSync(0); fs.writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
fs.writeFileSync('test/add.test.js', ${JSON.stringify(testFile(8))}); ${RESULT}`,
    );
  // The reviewer passes the review but is out of quota when asked to approve the test edit.
  const approver = node(
    'approver',
    `const p = require('fs').readFileSync(0, 'utf8');
if (p.includes('changed existing test files')) { console.error('Error: usage limit reached, try again later'); process.exit(1); }
console.log('VERDICT: pass');`,
    'codex',
  );
  const config = fixtureConfig({
    review: true,
    reviewFallback: false,
    learnStart: false,
    maxAttempts: 2,
    testFilesCommand: 'for f in {files}; do node "$f" || exit 1; done',
    tiers: [edit('weak'), edit('strong'), approver],
  });
  const card = parseCard('# T-44: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add(5, 3) shall be 8.\n');
  const r = run({ repo: dir, card, config });
  const builds = readLedger().filter((row) => !row.role);
  assert.equal(builds.length, 1, `no second build: ${JSON.stringify(builds.map((b) => b.model))}`);
  assert.equal(r.stopped, 'review-unavailable', r.failure);
  assert.equal(r.pendingReview, true, 'every other stage passed, so the head is kept for the next run');
  assert.match(r.failure, /quota/);
});

test('REQ-RUN-46 a card that names Keel’s own held-out dir, or a dir that holds it, keeps its tests when they are found defective', () => {
  const BAD =
    "import { add } from '../src/add.js';\nif (add(1, 1) !== 3) { console.log('not ok 1 - REQ-ADD-1 adds'); throw new Error('held-out failed'); }\n";
  // `own`: the card names Keel's per-card dir itself; `parent`: the dir that holds it, which Keel's dir does not exist in yet.
  for (const named of ['own', 'parent']) {
    process.env.KEEL_STATE_DIR = tmp('keel-state-');
    const { dir } = fixtureRepo();
    const key = `${basename(dir)}-${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 8)}-T-7`;
    const heldDir = join(process.env.KEEL_STATE_DIR, 'heldout', key);
    const cardDir = named === 'own' ? heldDir : dirname(heldDir);
    mkdirSync(join(cardDir, 'test'), { recursive: true });
    writeFileSync(join(cardDir, 'test', 'held.test.js'), BAD);
    const authored = join(tmp('keel-author-'), 'asked');
    const author = node(
      'author',
      `const fs = require('fs'); fs.readFileSync(0); fs.appendFileSync(${JSON.stringify(authored)}, 'x');
fs.mkdirSync('test', { recursive: true }); fs.writeFileSync('test/held.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(1, 1), 2);\\n"); ${RESULT}`,
      'author',
    );
    const builder = (m) => ({ provider: 'exec', model: m, effort: 'low', command: ['node', FAKE, 'good'] });
    const judge = {
      provider: 'exec',
      family: 'judge',
      model: 'judge',
      effort: 'high',
      command: ['node', FAKE, 'say:DEFECT: it asserts add(1,1) is 3'],
    };
    const card = parseCard(
      `# T-7: fix add\nkind: bug\nsize: M\nheldOut: ${cardDir}\n\n## Requirements\n- REQ-ADD-1: add(a, b) shall return a + b.\n`,
    );
    const lines = [];
    const r = run({
      repo: dir,
      card,
      config: fixtureConfig({
        tiers: [builder('b0'), builder('b1'), builder('b2'), author, judge],
        heldOutAuthorTier: 3,
        maxAttempts: 3,
        learnStart: false,
      }),
      log: (l) => lines.push(l),
    });
    assert.equal(r.stopped, 'max-attempts', `${named}: ${r.failure}`);
    assert.equal(readFileSync(join(cardDir, 'test', 'held.test.js'), 'utf8'), BAD, `${named}: the card’s own tests are never replaced`);
    assert.ok(!existsSync(authored), `${named}: nothing is re-authored over them`);
    assert.equal(readLedger().find((row) => row.heldOutDefect).heldOutDefect.replaced, false, named);
    assert.ok(
      lines.some((l) => /held-out re-author skipped: the card names/.test(l)),
      lines.join('\n'),
    );
  }
});
