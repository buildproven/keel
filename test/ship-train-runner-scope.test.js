// REQ-SHIP-41: a train in a repo with testScope "runner" keeps the runner's scope (owner decision 2027-01-01).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCard } from '../src/config.js';
import { combinedCard, parseCard as shipParseCard } from '../src/ship.js';
import { tmp } from './helpers.js';

const CARD = (block) => `# BUI-1: scope\nkind: feature\nsize: S\n\n\`\`\`keel\n${block}\n\`\`\`\n`;
const member = (branch, block) => ({ branch, title: branch, card: shipParseCard(CARD(block), `${branch}.md`) });
const plain = () => [member('a', 'paths: games/a/x.js'), member('b', 'paths: games/b/x.js')];
const scopeOf = (members, repoScope) =>
  parseCard(combinedCard('t', members, `${tmp('ship-runner-scope-')}/h`, [], repoScope), 'train.md').testScope;

test('REQ-SHIP-41 a two-member train with repo testScope "runner" does not ask for the full suite', () => {
  assert.equal(scopeOf(plain(), 'runner'), undefined);
});

test('REQ-SHIP-41 every other repo testScope still gives a two-member train the full suite', () => {
  for (const s of [undefined, null, 'affected', 'full']) assert.equal(scopeOf(plain(), s), 'full', String(s));
});

test('REQ-SHIP-41 a member card with testScope: full widens a "runner" train of any size', () => {
  const full = member('c', 'paths: games/c/x.js\ntestScope: full');
  assert.equal(scopeOf([...plain(), full], 'runner'), 'full');
  assert.equal(scopeOf([full], 'runner'), 'full');
});
