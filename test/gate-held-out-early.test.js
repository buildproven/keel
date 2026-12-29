// REQ-GATE-120, REQ-CARD-29: a held-out rule that needs only the card and the file system fails before any command runs
// (BUI-2832: a games gate ran the suite for 22m36s, then failed `held-out-required`).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { checkCard } from '../src/check-card.js';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { FIXED_SRC, FIXTURE_TEST, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-held-early-state-');
});

const card = (header) => parseCard(`# T-1: add sums\n${header}\n\n## Requirements\n\n- REQ-ADD-1: add shall sum.\n`);

/** A fixture repo with a fix on head, and a config whose install, checks and test command each leave a marker file. */
function setup() {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC });
  const marks = tmp('keel-held-early-marks-');
  const mark = (name) => `touch '${join(marks, name)}'; ${FIXTURE_TEST}`;
  const config = fixtureConfig({
    install: `touch '${join(marks, 'install')}'`,
    checks: { test: mark('check') },
    testCommand: mark('test'),
    heldOutCommand: mark('held'),
  });
  const ran = () => ['install', 'check', 'test', 'held'].filter((m) => existsSync(join(marks, m)));
  return { dir, base, config, ran };
}

const heldStage = (r) => r.results.find((x) => x.name === 'held-out');

test('REQ-GATE-120 a size M feature card with no heldOut fails held-out-required before install and any test command', () => {
  const { dir, base, config, ran } = setup();
  const r = gate({ repo: dir, base, card: card('kind: feature\nsize: M'), config });
  assert.equal(r.pass, false);
  const stage = heldStage(r);
  assert.equal(stage?.pass, false, JSON.stringify(r.results));
  assert.equal(stage.problems[0].rule, 'held-out-required');
  assert.deepEqual(ran(), [], 'no install, check, test or held-out command ran');
  assert.ok(!r.results.some((x) => ['test', 'red-proof'].includes(x.name)), JSON.stringify(r.results.map((x) => x.name)));
});

test('REQ-GATE-120 a heldOut that does not exist, or is not absolute, fails held-out-missing before any command', () => {
  for (const where of [join(tmp('keel-held-early-gone-'), 'missing'), 'relative/held']) {
    const { dir, base, config, ran } = setup();
    const r = gate({ repo: dir, base, card: card(`kind: feature\nsize: M\nheldOut: ${where}`), config });
    assert.equal(heldStage(r)?.problems[0]?.rule, 'held-out-missing', JSON.stringify(r.results));
    assert.deepEqual(ran(), [], where);
  }
});

test('REQ-GATE-120 a heldOut directory that holds no file fails held-out-empty before any command', () => {
  const { dir, base, config, ran } = setup();
  const empty = tmp('keel-held-early-empty-');
  mkdirSync(join(empty, 'sub'));
  const r = gate({ repo: dir, base, card: card(`kind: bug\nsize: L\nheldOut: ${empty}`), config });
  assert.equal(heldStage(r)?.problems[0]?.rule, 'held-out-empty', JSON.stringify(r.results));
  assert.deepEqual(ran(), []);
});

test('REQ-GATE-120 a size S card with no heldOut still runs its commands and passes', () => {
  const { dir, base, config, ran } = setup();
  const r = gate({ repo: dir, base, card: card('kind: bug\nsize: S'), config });
  assert.equal(r.pass, true, JSON.stringify(r.results));
  assert.equal(heldStage(r), undefined);
  assert.ok(ran().includes('test'), ran().join(', '));
});

/** The lines and exit code of `checkCard` on a card file with `header`, at HEAD of a fixture repo with `files`. */
async function check(header, files = {}) {
  const { dir } = fixtureRepo();
  if (Object.keys(files).length) commit(dir, files);
  const file = join(tmp('keel-held-early-card-'), 'BUI-9.md');
  writeFileSync(file, `# BUI-9: add sums\n${header}\npaths: src/add.js\n\n## Requirements\n\n- REQ-ADD-1: add shall sum.\n`);
  const lines = [];
  const code = await checkCard({ repo: dir, base: 'HEAD', target: file, issues: async () => [], log: (m) => lines.push(m) });
  return { code, lines };
}

const warned = (lines) => lines.filter((l) => /^check-card BUI-9: warning: .*held-out-required/.test(l));

test('REQ-CARD-29 check-card warns that a size M feature card file names no heldOut, and keeps its exit code', async () => {
  const { code, lines } = await check('kind: feature\nsize: M');
  const w = warned(lines);
  assert.equal(w.length, 1, lines.join('\n'));
  assert.match(w[0], /`heldOut`/);
  assert.equal(code, 0, 'the warning does not change the exit code');
  assert.ok(lines.at(-1).includes(': pass '), lines.join('\n'));
});

test('REQ-CARD-29 check-card gives no held-out warning for a size S card, a chore, a card with heldOut, or a size keel.json exempts', async () => {
  const held = tmp('keel-held-early-dir-');
  for (const [header, files] of [
    ['kind: feature\nsize: S', {}],
    ['kind: chore\nsize: M', {}],
    [`kind: bug\nsize: M\nheldOut: ${held}`, {}],
    ['kind: bug\nsize: M', { 'keel.json': '{"heldOutRequired":["L"]}\n' }],
  ]) {
    const { code, lines } = await check(header, files);
    assert.deepEqual(warned(lines), [], `${header}\n${lines.join('\n')}`);
    assert.equal(code, 0, header);
  }
});
