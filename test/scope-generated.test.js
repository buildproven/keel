// REQ-GATE-119: a file keel.json `generated` builds follows its source, so it is in scope for every card.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { buildPrompt } from '../src/run.js';
import { outOfCardScope } from '../src/scan.js';
import { FIXED_SRC, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo } from './helpers.js';

const card = (header) => parseCard(`# T-1: test card\n${header}\n`);
const PATHS = 'kind: bug\nsize: S\npaths: src/**, test/**';
const generated = { 'dist/app.mjs': 'npm run bundle' };
const scopeOf = (config) => {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC, 'dist/app.mjs': 'x\n', 'dist/other.mjs': 'x\n' });
  return gate({ repo: dir, base, card: card(PATHS), config })
    .results.find((x) => x.name === 'scope')
    .problems.map((p) => p.path);
};

test('REQ-GATE-119 the gate counts a generated file as in scope, and only that file', () => {
  assert.deepEqual(scopeOf(fixtureConfig({ generated })), ['dist/other.mjs']);
});

test('REQ-GATE-119 without the generated entry the same file is out of scope', () => {
  assert.deepEqual(scopeOf(fixtureConfig()), ['dist/app.mjs', 'dist/other.mjs']);
});

test('REQ-GATE-119 the check that drops files from a failed attempt keeps a generated file', () => {
  const c = card(PATHS);
  assert.deepEqual(outOfCardScope(['src/a.js', 'dist/app.mjs', 'README.md'], c, generated), ['README.md']);
  assert.deepEqual(outOfCardScope(['dist/app.mjs'], c), ['dist/app.mjs']);
  assert.deepEqual(outOfCardScope(['README.md'], card('kind: bug\nsize: S'), generated), [], 'no paths, no scope check');
});

test('REQ-GATE-119 the builder prompt names each generated file with its command', () => {
  assert.match(buildPrompt(card(PATHS), fixtureConfig({ generated })), /dist\/app\.mjs \(`npm run bundle`\)\. They are always in scope/);
  assert.doesNotMatch(buildPrompt(card(PATHS), fixtureConfig()), /These files are generated/);
});
