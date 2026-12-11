import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
// Namespace imports: on the code before BUI-2445, a missing export fails only its own test.
import * as gates from '../src/gate.js';
import * as runs from '../src/run.js';
import { commit, fixtureConfig, fixtureRepo, tmp, write } from './helpers.js';

const { gate } = gates;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

// Fixture sources are built from parts: a line that starts with a test call in this file would read as a test title
// (REQ-TRACE-1).
const src = (...lines) => `${lines.join('\n')}\n`;
const HEAD = ["import assert from 'node:assert';", "import { it } from 'node:test';", "import { add } from '../src/add.js';"];
const BUGGY = { 'src/add.js': 'export const add = (a, b) => a - b;\n' };
const FIXED = { 'src/add.js': 'export const add = (a, b) => a + b;\n' };
const addTest = (title, sum) =>
  src(...HEAD, `it('${title}', () => {`, `  assert.strictEqual(add(5, 3), ${sum});`, '  assert.ok(add(0, 0) === 0);', '});');
const FILES_COMMAND = 'for f in {files}; do node "$f" || exit 1; done';
const card = (over = {}) => ({
  id: 'c1',
  kind: 'bug',
  size: 'S',
  paths: [],
  allowEdits: [],
  acceptance: [],
  heldOut: null,
  text: '# c1\n\n- REQ-ADD-1: add shall sum.\n',
  ...over,
});

/** A repo whose head fixes add and edits the existing test/add.test.js from `before` to `after`. */
function edited(before, after, over = {}) {
  const { dir, base } = fixtureRepo({ ...BUGGY, 'test/add.test.js': before });
  commit(dir, { ...FIXED, 'test/add.test.js': after });
  return { dir, base, config: fixtureConfig({ testFilesCommand: FILES_COMMAND, ...over }) };
}

/** An exec tier that runs `onEdit` (JS) for the test-edit question and passes every review. */
const tier = (family, model, onEdit) => ({
  provider: 'exec',
  family,
  model,
  effort: 'high',
  command: [
    'node',
    '-e',
    `const fs = require('fs'); const p = fs.readFileSync(0, 'utf8');
if (p.includes('changed existing test files')) { ${onEdit} }
else console.log('VERDICT: pass');`,
  ],
});

test('REQ-GATE-89 a test-edit approver that cannot sign in adds the IMPROVE sign-in line to the receipt', () => {
  const out = tier('codex', 'codex-out', "console.error('unexpected status 401 Unauthorized'); process.exit(1);");
  const { dir, base, config } = edited(addTest('adds', 2), addTest('adds', 8), { review: true, reviewFallback: false, tiers: [out] });
  const r = gate({ repo: dir, base, card: card(), config, reviewer: out });
  assert.equal(r.pass, false);
  const stage = r.results.at(-1);
  assert.equal(stage.name, 'test-edits', JSON.stringify(r.results, null, 1));
  assert.equal(stage.problems[0].rule, 'review-unavailable');
  const lines = (r.improve ?? []).filter((l) => /cannot sign in/.test(l));
  assert.deepEqual(lines.length, 1, JSON.stringify(r.improve));
  assert.match(lines[0], /^IMPROVE: reviewer exec\/codex-out\/high cannot sign in, so a fallback is lost; .*codex login/);
  // Out for sign-in on the test-edit question only, so the line can come only from test-edits; a fallback approves.
  const ok = tier('codex', 'codex-ok', "console.log('APPROVE: the card makes 8 the sum');");
  const both = edited(addTest('adds', 2), addTest('adds', 8), { review: true, tiers: [out, ok] });
  const approved = gate({ repo: both.dir, base: both.base, card: card(), config: both.config, reviewer: out });
  assert.equal(approved.pass, true, JSON.stringify(approved.results, null, 1));
  assert.equal(approved.results.find((x) => x.name === 'test-edits').approval.by, 'exec/codex-ok/high');
  assert.equal(
    (approved.improve ?? []).filter((l) => /^IMPROVE: reviewer exec\/codex-out\/high cannot sign in/.test(l)).length,
    1,
    `a fallback approved, but the lost one is named: ${JSON.stringify(approved.improve)}`,
  );
});

test('REQ-GATE-89 with waitReview, a gate whose test-edit approvers are out waits for the reset, then runs test-edits and review again', () => {
  const flag = join(tmp('keel-flag-'), 'ran');
  // Out of quota until the flag exists, then approves; the review question always passes.
  const once = tier(
    'codex',
    'codex-once',
    `if (!fs.existsSync(${JSON.stringify(flag)})) { fs.writeFileSync(${JSON.stringify(flag)}, ''); console.error('You have hit your usage limit. Try again at 10:09 AM.'); process.exit(1); }
console.log('APPROVE: the card makes 8 the sum');`,
  );
  // Out for sign-in on every call: a lost fallback of the approver's own family.
  const signedOut = tier('codex', 'codex-auth', "console.error('unexpected status 401 Unauthorized'); process.exit(1);");
  const { dir, base, config } = edited(addTest('adds', 2), addTest('adds', 8), { review: true, tiers: [once, signedOut] });
  const slept = [];
  const logged = [];
  const r = gate({
    repo: dir,
    base,
    card: card(),
    config,
    reviewer: once,
    waitReviewHours: 24,
    // The clock is set, so "Try again at 10:09 AM" is 69 minutes away on any day, in any zone, through any DST change.
    now: () => new Date(2026, 5, 15, 9, 0, 0),
    sleep: (ms) => slept.push(ms),
    log: (l) => logged.push(l),
  });
  assert.deepEqual(slept, [69 * 60000 + 60000], 'the gate waited once for the named reset');
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 1));
  const names = r.results.map((x) => x.name);
  assert.equal(new Set(names).size, names.length, `each stage is on the receipt once: ${names}`);
  assert.equal(names.at(-2), 'test-edits');
  assert.equal(names.at(-1), 'review');
  assert.equal(r.results.find((x) => x.name === 'test-edits').approval.by, 'exec/codex-once/high');
  const fix = logged.findIndex((l) => /codex-auth\/high cannot sign in/.test(l));
  const wait = logged.findIndex((l) => /waiting 70 min/.test(l));
  assert.ok(fix >= 0 && wait > fix, `the sign-in fix is printed before the wait: ${JSON.stringify(logged)}`);
  assert.ok(
    (r.improve ?? []).some((l) => /codex-auth\/high cannot sign in/.test(l)),
    `the lost fallback stays on the receipt: ${JSON.stringify(r.improve)}`,
  );
});

/** Run fn with GIT_TRACE on; returns fn's result and the SHAs every `git worktree add` checked out. */
function traced(fn) {
  const trace = join(tmp('keel-trace-'), 'git.trace');
  const before = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  try {
    const out = fn();
    const adds = existsSync(trace)
      ? readFileSync(trace, 'utf8')
          .split('\n')
          .filter((l) => /built-in: git .*worktree add /.test(l))
          .map((l) => l.trim().split(' ').at(-1))
      : [];
    return { out, adds };
  } finally {
    if (before === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = before;
  }
}

test("REQ-GATE-90 held-out on base runs in the gate's shared base checkout, prepared once with red proof", () => {
  const { dir, base } = fixtureRepo({ ...BUGGY, 'test/basic.test.js': "import assert from 'node:assert';\nassert.ok(true);\n" });
  commit(dir, {
    ...FIXED,
    'test/sum.test.js': "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(2, 3), 5);\n",
  });
  const held = tmp('keel-held-');
  write(held, {
    'test/held.test.js': "import assert from 'node:assert';\nimport { add } from '../src/add.js';\nassert.strictEqual(add(4, 4), 8);\n",
  });
  const installs = join(tmp('keel-install-'), 'installs.log');
  const config = fixtureConfig({ install: `echo "$(git rev-parse HEAD)" >> ${JSON.stringify(installs)}` });
  const { out: receipt, adds } = traced(() =>
    gate({ repo: dir, base, card: parseCard(`# T-1: test card\nkind: bug\nsize: S\nheldOut: ${held}\n`), config }),
  );
  assert.equal(receipt.pass, true, JSON.stringify(receipt.results, null, 1));
  assert.ok(
    receipt.results.some((x) => x.name === 'red-proof' && x.pass) && receipt.results.some((x) => x.name === 'held-out' && x.pass),
    'red proof and held-out both ran',
  );
  assert.deepEqual(
    adds.filter((sha) => sha === base),
    [base],
    `one base worktree for red proof and held-out: ${adds.join(', ')}`,
  );
  const onBase = readFileSync(installs, 'utf8')
    .trim()
    .split('\n')
    .filter((sha) => sha === base);
  assert.equal(onBase.length, 1, 'base is installed once');
});

test("REQ-RUN-92 the held-out author prompt names the card's folders as the only place its files may go", () => {
  assert.deepEqual(gates.cardFolders(['src/**', 'test/**', '**/*.md']), ['src/', 'test/']);
  assert.deepEqual(gates.cardFolders(['app/models/*.py', 'tests/test_models.py', 'README.md']), ['app/models/', 'tests/']);
  assert.deepEqual(gates.cardFolders(['**/*.md', 'README.md']), []);
  assert.deepEqual(gates.cardFolders([]), []);
  const prompt = runs.authorPrompt(card({ paths: ['src/**', 'test/**'] }));
  assert.match(prompt, /under src\/ or test\//);
  assert.match(prompt, /repository root/);
  const anywhere = runs.authorPrompt(card({ paths: ['**/*.md'] }));
  assert.doesNotMatch(anywhere, /repository root/, 'a card with no folder sets no folder rule');
});

test('REQ-GATE-91 an approved allowEdits file may rename a test when the card names the new title; another rename stays locked', () => {
  const approve = tier('codex', 'codex-ok', "console.log('APPROVE: the card makes 8 the sum');");
  const approved = (text) => card({ text, allowEdits: ['test/add.test.js'], approvedEdits: ['test/add.test.js'] });
  const run = (text, after) => {
    const { dir, base, config } = edited(addTest('add(5, 3) is 2', 2), after, { review: true, tiers: [approve] });
    return gate({ repo: dir, base, card: approved(text), config, reviewer: approve });
  };
  const named = run('# c1\n\n- REQ-ADD-1: add(5, 3) shall be 8.\n', addTest('add(5, 3) is 8', 8));
  assert.equal(named.pass, true, JSON.stringify(named.results, null, 1));
  const relaxed = named.results.find((x) => x.name === 'locked').relaxed ?? [];
  assert.deepEqual(
    relaxed.map((x) => x.path),
    ['test/add.test.js'],
  );
  assert.match(relaxed[0].proof, /renamed "add\(5, 3\) is 2" to "add\(5, 3\) is 8"/);
  assert.equal(named.results.find((x) => x.name === 'test-edits')?.pass, true, 'the cross-family verdict still runs');
  // The card does not name what the new title says: still a removed test.
  const unnamed = run('# c1\n\n- REQ-ADD-1: add shall sum.\n', addTest('add(5, 3) is 8', 8));
  assert.equal(unnamed.pass, false);
  const why = unnamed.results.find((x) => x.name === 'locked').problems.find((p) => p.rule === 'existing-test-changed')?.why;
  assert.match(why ?? '', /test removed or renamed: add\(5, 3\) is 2/);
  // A file not approved by another family keeps the rule: every test name stays.
  const { dir, base, config } = edited(addTest('add(5, 3) is 2', 2), addTest('add(5, 3) is 8', 8), {
    review: true,
    tiers: [approve],
  });
  const plain = gate({ repo: dir, base, card: card({ text: '# c1\n\n- REQ-ADD-1: add(5, 3) shall be 8.\n' }), config, reviewer: approve });
  assert.equal(plain.pass, false);
});
