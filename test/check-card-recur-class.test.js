// REQ-CARD-27: a Bug card's Prevention section names the `keel report --recur` class it should stop (BUI-2736).
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { checkCard } from '../src/check-card.js';
import { recurClass } from '../src/config.js';
import { fixtureRepo, tmp } from './helpers.js';

const WARNING = 'warning: Prevention names no recur class: add "Recur class: <class>" from keel report --recur';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-check-recur-state-');
});

/** The lines and exit code of `checkCard` on a card file with `header` lines and `body`, at HEAD of a fixture repo. */
async function check(header, body) {
  const { dir } = fixtureRepo();
  const file = join(tmp('keel-check-recur-card-'), 'BUI-9.md');
  writeFileSync(file, `# BUI-9: add sums\n${header}\npaths: src/add.js\n\n## Requirements\n\n- REQ-ADD-1: add shall sum.\n${body}`);
  const lines = [];
  const code = await checkCard({ repo: dir, base: 'HEAD', target: file, issues: async () => [], log: (m) => lines.push(m) });
  return { code, lines };
}

const PREVENTION = '\n## Root cause\n\nadd subtracts.\n\n## Prevention\n\nA test pins add.\n';

test('REQ-CARD-27 a bug card with a Prevention section and no class line prints the warning and exits as before', async () => {
  const { code, lines } = await check('kind: bug\nsize: S', PREVENTION);
  assert.ok(lines.includes(`check-card BUI-9: ${WARNING}`), lines.join('\n'));
  assert.equal(code, 0, 'the warning does not change the exit code');
  assert.ok(lines.at(-1).includes(': pass '), lines.join('\n'));
  const plain = await check('kind: bug\nsize: S', '');
  assert.equal(plain.code, code, 'the same card with no Prevention section exits the same');
});

test('REQ-CARD-27 a bug card whose Prevention section has "Recur class: test flaky" prints no warning', async () => {
  const { code, lines } = await check('kind: bug\nsize: S', `${PREVENTION}\nRecur class: test flaky\n`);
  assert.equal(code, 0);
  assert.ok(!lines.some((l) => l.includes('recur class')), lines.join('\n'));
});

test('REQ-CARD-27 a feature card with no Prevention section prints no warning', async () => {
  const { code, lines } = await check('kind: feature\nsize: S', '');
  assert.equal(code, 0);
  assert.ok(!lines.some((l) => l.includes('recur class')), lines.join('\n'));
});

test('REQ-CARD-27 a feature card with a Prevention section and no class line prints no warning', async () => {
  const { lines } = await check('kind: feature\nsize: S', PREVENTION);
  assert.ok(!lines.some((l) => l.includes('recur class')), lines.join('\n'));
});

test('REQ-CARD-27 a Bug-labeled issue whose keel block says kind: feature gets the warning', async () => {
  const { dir } = fixtureRepo();
  const issue = {
    id: 'T-7',
    title: 'add sums',
    description: `- REQ-ADD-1: add shall sum.\n${PREVENTION}\n\`\`\`keel\nkind: feature\nsize: S\npaths: src/add.js\n\`\`\`\n`,
    priority: 2,
    createdAt: '2026-12-01',
    labels: ['Bug'],
    estimate: null,
    blockedBy: [],
  };
  const lines = [];
  const code = await checkCard({ repo: dir, base: 'HEAD', target: 'T-7', issues: async () => [issue], log: (m) => lines.push(m) });
  assert.equal(code, 0, lines.join('\n'));
  assert.ok(lines.includes(`check-card T-7: ${WARNING}`), lines.join('\n'));
});

test('REQ-CARD-27 the class is read from the Prevention section only, as written, list marker, bold and code span allowed', () => {
  assert.equal(recurClass('# X\n\n## Prevention\n\nRecur class: test test-load-flaky\n'), 'test test-load-flaky');
  assert.equal(
    recurClass('## Prevention\n\n- **Recur class:** `locked existing-test-changed`\n\n## Acceptance\n'),
    'locked existing-test-changed',
  );
  assert.equal(recurClass('## Requirements\n\nRecur class: test flaky\n\n## Prevention\n\nA test.\n'), null, 'outside Prevention');
  assert.equal(recurClass('## Prevention\n\nA test.\n\n## Acceptance\n\nRecur class: test flaky\n'), null, 'after Prevention ends');
  assert.equal(recurClass('## Prevention\n\nRecur class:   \n'), null, 'an empty class is none');
  assert.equal(recurClass('## Requirements\n\n- REQ-A-1: x.\n'), null, 'no Prevention section');
  assert.equal(recurClass(undefined), null);
});
