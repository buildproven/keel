// REQ-SHIP-41: a merge train of two or more members runs the full suite (BUI-2697).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCard } from '../src/config.js';
import { combinedCard, parseCard as shipParseCard } from '../src/ship.js';
import { tmp } from './helpers.js';

const CARD = (block) => `# BUI-1: scope\nkind: feature\nsize: S\n\n## Requirements\n\n\`\`\`keel\n${block}\n\`\`\`\n`;
const member = (branch, block) => ({ branch, title: branch, card: shipParseCard(CARD(block), `${branch}.md`) });
const header = (text) => text.split('\n## ')[0];

test('REQ-SHIP-41 a train of two or more members has testScope: full; a one-member train keeps the member value', () => {
  const dir = tmp('ship-train-scope-');
  const text = combinedCard('t1', [member('a', 'paths: src/a.js'), member('b', 'paths: src/b.js')], `${dir}/h1`, []);
  assert.match(header(text), /^testScope: full$/m);
  assert.equal(parseCard(text, 'train.md').testScope, 'full');
  assert.equal(shipParseCard(text, 'train.md').testScope, 'full');
  const three = combinedCard(
    't2',
    ['a', 'b', 'c'].map((b) => member(b, `paths: src/${b}.js`)),
    `${dir}/h2`,
    [],
  );
  assert.equal(header(three).match(/^testScope: full$/gm).length, 1);
  // A one-member train keeps the member's value: no testScope without it, testScope: full with it.
  const plain = combinedCard('t3', [member('a', 'paths: src/a.js')], `${dir}/h3`, []);
  assert.doesNotMatch(plain, /testScope/);
  assert.equal(parseCard(plain, 'train.md').testScope, undefined);
  const full = combinedCard('t4', [member('a', 'paths: src/a.js\ntestScope: full')], `${dir}/h4`, []);
  assert.equal(header(full).match(/^testScope: full$/gm).length, 1);
  assert.equal(shipParseCard(full, 'train.md').testScope, 'full');
});
