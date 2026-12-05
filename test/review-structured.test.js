import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { approveEdits, judgeHeldOut, reviewStage, testEditStage } from '../src/review.js';
import { workerCommand } from '../src/workers.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const card = parseCard('# T-1: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const claude = { provider: 'claude', model: 'opus', effort: 'high' };
const codex = { provider: 'codex', model: 'gpt', effort: 'high' };

/** The JSON result line `claude -p --output-format json` prints; `extra` holds `structured_output` when given. */
const claudeResult = (result, extra = {}) =>
  JSON.stringify({ type: 'result', is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 }, result, ...extra });
/** The JSONL events `codex exec --json` prints, ending with `text` as the agent message. */
const codexEvents = (text) =>
  [
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
  ].join('\n');

/**
 * Stand-in `claude` and `codex` CLIs that print `out[name]` and append their argv and prompt as one JSON line to the
 * log, put first on PATH while `fn` runs. Returns fn's result and the logged calls.
 */
function withClis(out, fn) {
  const bin = tmp('keel-clis-');
  const log = join(bin, 'argv.jsonl');
  for (const name of ['claude', 'codex']) {
    const file = join(bin, name);
    const body = `const fs = require('fs'); const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cli: ${JSON.stringify(name)}, argv: process.argv.slice(2), prompt }) + '\\n');
process.stdout.write(${JSON.stringify(out[name] ?? '')});`;
    writeFileSync(file, `#!${process.execPath}\n${body}\n`);
    chmodSync(file, 0o755);
  }
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${saved}`;
  try {
    const result = fn();
    let calls = [];
    try {
      calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e; // no CLI ran
    }
    return { result, calls };
  } finally {
    process.env.PATH = saved;
  }
}

const schemaOf = (argv) => JSON.parse(argv[argv.indexOf('--json-schema') + 1]);

/** A change to src/add.js reviewed by `tiers[0]`, with the rest as fallbacks. */
function review(tiers, out) {
  const { dir, base } = fixtureRepo();
  const head = commit(dir, { 'src/add.js': 'export const add = (a, b) => a + b;\n' });
  const config = fixtureConfig({ review: true, reviewFallback: true, tiers: [...tiers].reverse() });
  const changed = [{ path: 'src/add.js' }];
  return withClis(out, () => reviewStage({ repo: dir, base, head, card, config, changed, reviewer: tiers[0] }));
}

const FINDINGS = [
  { severity: 'medium', path: 'src/add.js', line: 1, text: 'add ignores -0' },
  { severity: 'low', path: 'src/add.js', line: 1, text: 'no doc comment' },
  { severity: 'high', path: 'src/other.js', line: 3, text: 'not in the diff' },
];
const TEXT_REVIEW = `${FINDINGS.map((f) => `FINDING ${f.severity} ${f.path}:${f.line} ${f.text}`).join('\n')}\nVERDICT: block\n`;
const verdict = (r) => ({ pass: r.pass, problems: r.problems, notes: r.notes, unparsed: r.unparsed });

test('REQ-GATE-84 a Claude reviewer gets --json-schema and its structured_output gives the same result as the text path', () => {
  const structured = review([claude], { claude: claudeResult('done', { structured_output: { findings: FINDINGS, verdict: 'block' } }) });
  const text = review([codex], { codex: codexEvents(TEXT_REVIEW) });
  assert.deepEqual(verdict(structured.result), verdict(text.result));
  assert.equal(structured.result.pass, false);
  assert.deepEqual(
    structured.result.problems.map((p) => [p.rule, p.severity, p.path, p.line, p.text]),
    [['review-finding', 'medium', 'src/add.js', 1, 'add ignores -0']],
  );
  assert.equal(structured.calls.length, 1);
  const schema = schemaOf(structured.calls[0].argv);
  assert.deepEqual(schema.required.sort(), ['findings', 'verdict']);
});

test('REQ-GATE-84 workerCommand adds --json-schema only for a Claude call given a schema', () => {
  const config = fixtureConfig();
  const schema = { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] };
  const plain = workerCommand(claude, 'p', config);
  assert.ok(!plain.args.includes('--json-schema'), 'a builder call stays as before');
  const asked = workerCommand(claude, 'p', config, null, schema);
  assert.deepEqual(schemaOf(asked.args), schema);
  const at = asked.args.indexOf('--json-schema');
  assert.deepEqual([...asked.args.slice(0, at), ...asked.args.slice(at + 2)], plain.args, 'only the schema pair is added');
  assert.deepEqual(workerCommand(codex, 'p', config, null, schema).args, workerCommand(codex, 'p', config).args);
});

test('REQ-GATE-84 an edit approval and a held-out verdict from Claude come from structured_output', () => {
  const config = fixtureConfig({ reviewFallback: true, tiers: [claude] });
  const builder = { provider: 'exec', family: 'codex', model: 'b', effort: 'low', command: ['true'] };
  const approval = withClis(
    { claude: claudeResult('ok', { structured_output: { word: 'APPROVE', reason: 'REQ-ADD-1 changes it' } }) },
    () => approveEdits({ config, builder, card, request: 'need it', paths: ['test/basic.test.js'], cwd: fixtureRepo().dir }),
  );
  assert.equal(approval.result.approved, true);
  assert.equal(approval.result.reason, 'REQ-ADD-1 changes it');
  assert.deepEqual(schemaOf(approval.calls[0].argv).properties.word.enum, ['APPROVE', 'DENY']);

  const { dir, base } = fixtureRepo();
  const held = withClis(
    { claude: claudeResult('ok', { structured_output: { word: 'DEFECT', reason: 'asserts a name the card never gives' } }) },
    () => judgeHeldOut({ config, builder, card, files: [{ path: 'h.test.js', text: 'x' }], output: 'fail', cwd: dir, head: base }),
  );
  assert.equal(held.result.answer.defect, true);
  assert.equal(held.result.answer.reason, 'asserts a name the card never gives');
  assert.deepEqual(schemaOf(held.calls[0].argv).properties.word.enum, ['DEFECT', 'VALID']);
});

test('REQ-GATE-85 a Claude review with no or invalid structured_output gives no answer and moves to the fallback, never to regex', () => {
  const offSchema = [
    {},
    { structured_output: null },
    { structured_output: { findings: [], verdict: 'maybe' } },
    { structured_output: { findings: [{ severity: 'medium', path: 'src/add.js', line: '1', text: 'x' }], verdict: 'block' } },
    { structured_output: { verdict: 'pass' } },
  ];
  for (const extra of offSchema) {
    // The text answer would pass the text parser; it must not be read for a Claude reviewer.
    const r = review([claude, codex], {
      claude: claudeResult('VERDICT: pass', extra),
      codex: codexEvents('FINDING medium src/add.js:1 bug\nVERDICT: block\n'),
    });
    assert.equal(r.result.fallback?.status, 'no verdict', JSON.stringify(extra));
    assert.equal(r.result.reviewer, 'codex/gpt/high');
    assert.equal(r.result.pass, false);
    assert.deepEqual(
      r.result.unavailable.map((u) => [u.reviewer, u.status]),
      [['claude/opus/high', 'no verdict']],
    );
  }
});

test('REQ-GATE-85 a Claude approver with no valid structured_output gives no answer and the fallback decides', () => {
  const config = fixtureConfig({ reviewFallback: true, tiers: [codex, claude] });
  const builder = { provider: 'exec', family: 'codex', model: 'b', effort: 'low', command: ['true'] };
  const r = withClis(
    { claude: claudeResult('APPROVE: yes', { structured_output: { word: 'MAYBE', reason: 'x' } }), codex: codexEvents('DENY: weakens it') },
    () => approveEdits({ config, builder, card, request: 'need it', paths: ['test/basic.test.js'], cwd: fixtureRepo().dir }),
  );
  assert.equal(r.result.approved, false);
  assert.equal(r.result.by, 'codex/gpt/high');

  const { dir, base } = fixtureRepo();
  const only = fixtureConfig({ reviewFallback: true, tiers: [claude] });
  const held = withClis({ claude: claudeResult('DEFECT: wrong') }, () =>
    judgeHeldOut({ config: only, builder, card, files: [{ path: 'h.test.js', text: 'x' }], output: 'fail', cwd: dir, head: base }),
  );
  assert.equal(held.result.answer, null);
  assert.match(held.result.why, /claude\/opus\/high: no valid structured_output/);
});

test('REQ-GATE-85 a test-edit verdict from Claude with no structured_output keeps the lock', () => {
  const { dir, base } = fixtureRepo();
  const head = commit(dir, { 'test/basic.test.js': "import assert from 'node:assert';\nassert.ok(true);\nassert.ok(1);\n" });
  const config = fixtureConfig({ review: true, reviewFallback: true, tiers: [claude] });
  const r = withClis({ claude: claudeResult('APPROVE: fine') }, () =>
    testEditStage({ repo: dir, from: base, head, card, config, reviewer: claude, files: ['test/basic.test.js'] }),
  );
  assert.equal(r.result.pass, false);
  assert.match(r.result.problems[0].why, /no approval: claude\/opus\/high: no valid structured_output/);
  assert.ok(r.calls[0].argv.includes('--json-schema'));
});

test('REQ-GATE-86 a Codex reviewer still answers in text, with no --json-schema', () => {
  const config = fixtureConfig({ reviewFallback: true, tiers: [codex] });
  const builder = { provider: 'exec', family: 'claude', model: 'b', effort: 'low', command: ['true'] };
  const r = withClis({ codex: codexEvents('APPROVE: REQ-ADD-1 makes the old value wrong') }, () =>
    approveEdits({ config, builder, card, request: 'need it', paths: ['test/basic.test.js'], cwd: fixtureRepo().dir }),
  );
  assert.equal(r.result.approved, true);
  assert.equal(r.result.reason, 'REQ-ADD-1 makes the old value wrong');
  assert.ok(!r.calls[0].argv.includes('--json-schema'));

  const reviewed = review([codex], { codex: codexEvents('VERDICT: pass\n') });
  assert.equal(reviewed.result.pass, true);
  assert.ok(!reviewed.calls[0].argv.includes('--json-schema'));
});

test('REQ-GATE-84 an approval, test-edit, or held-out prompt asks a Claude tier for the schema fields and a Codex tier for the line', () => {
  const builder = { provider: 'exec', family: 'other', model: 'b', effort: 'low', command: ['true'] };
  // Both tiers give no answer, so each is asked and its prompt logged.
  const out = { claude: claudeResult('none'), codex: codexEvents('none') };
  const config = fixtureConfig({ review: true, reviewFallback: true, tiers: [codex, claude] });
  const { dir, base } = fixtureRepo();
  const head = commit(dir, { 'test/basic.test.js': "import assert from 'node:assert';\nassert.ok(true);\nassert.ok(1);\n" });
  const asks = {
    approval: [
      /Set word to APPROVE, with reason <the requirement that makes the test wrong>, or to DENY, with reason <why>\./,
      'Answer with exactly one line: APPROVE: <the requirement that makes the test wrong> or DENY: <why>.',
    ],
    held: [
      /Set word to DEFECT, with reason <why>, or to VALID, with reason <why>\./,
      'Answer with exactly one line: DEFECT: <why> or VALID: <why>.',
    ],
    edits: [
      /Set word to APPROVE, with reason <why the edited tests check at least as much as before>, or to DENY, with reason <what the edit weakens>\./,
      'Answer with exactly one line: APPROVE: <why the edited tests check at least as much as before> or DENY: <what the edit weakens>.',
    ],
  };
  const runs = {
    approval: () => approveEdits({ config, builder, card, request: 'need it', paths: ['test/basic.test.js'], cwd: dir }),
    held: () => judgeHeldOut({ config, builder, card, files: [{ path: 'h.test.js', text: 'x' }], output: 'fail', cwd: dir, head }),
    // Same-family fallbacks only: a second Claude tier stands in for the reviewer's own family.
    edits: () =>
      testEditStage({
        repo: dir,
        from: base,
        head,
        card,
        config: { ...config, tiers: [claude, { ...claude, model: 'sonnet' }] },
        reviewer: { ...claude, model: 'sonnet' },
        files: ['test/basic.test.js'],
      }),
  };
  for (const [kind, [structuredAsk, textLine]] of Object.entries(asks)) {
    const { calls } = withClis(out, runs[kind]);
    const claudeCall = calls.find((c) => c.cli === 'claude');
    assert.match(claudeCall.prompt, structuredAsk, kind);
    assert.ok(!claudeCall.prompt.includes('Answer with exactly one line'), `${kind}: no text-line wording with --json-schema`);
    if (kind === 'edits') continue; // no Codex tier is asked for a Claude reviewer's test edits
    assert.ok(calls.find((c) => c.cli === 'codex').prompt.includes(textLine), `${kind}: the Codex prompt keeps its line`);
  }
});
