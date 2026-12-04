import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCard } from '../src/config.js';
import { buildPrompt } from '../src/run.js';
import { fixtureConfig } from './helpers.js';

const prompt = buildPrompt(parseCard('# T-1: card\nkind: chore\nsize: S\n'), fixtureConfig(), null);

test('REQ-RUN-43 the builder traces every requirement through implementation and a test', () => {
  assert.match(prompt, /re-read the card and (?:your )?full diff/i);
  assert.match(prompt, /trace every card requirement to (?:its )?implementation and a test/i);
  assert.match(prompt, /remove unrelated changes/i);
});

test('REQ-RUN-43 the builder traces changed contracts through the whole system', () => {
  for (const term of [/producers/i, /adapters/i, /consumers/i, /sibling implementations/i]) assert.match(prompt, term);
});

test('REQ-RUN-43 the builder checks compatibility and sources of truth', () => {
  assert.match(prompt, /defaults and fallbacks/i);
  assert.match(prompt, /docs, config, generated artifacts, and saved or legacy data stay consistent/i);
});
