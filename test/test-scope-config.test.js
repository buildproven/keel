// REQ-CFG-3: the `keel.json` fields and the card field that set a gate's test scope (BUI-2695).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CardError, DEFAULTS, loadConfig, parseCard } from '../src/config.js';
import { builtCardText, combinedCard, parseCard as shipParseCard } from '../src/ship.js';
import { commit, fixtureRepo, tmp } from './helpers.js';

const withChecks = { checks: { test: 'npm test' }, testCommand: 'npm test' };

function load(cfg) {
  const { dir } = fixtureRepo();
  return loadConfig(dir, commit(dir, { 'keel.json': JSON.stringify({ ...withChecks, ...cfg }) }));
}

const CARD = (block) => `# BUI-1: scope\nkind: feature\nsize: S\n\n## Requirements\n\n\`\`\`keel\n${block}\n\`\`\`\n`;

test('REQ-CFG-3 the test-scope fields default to null, no regression tests, the lockfile globs, and 50 paths', () => {
  const config = load({});
  assert.equal(config.testScope, null);
  assert.deepEqual(config.regressionTests, []);
  assert.equal(config.fullSuiteOverFiles, 50);
  assert.deepEqual(config.fullSuitePaths, [
    '**/package.json',
    '**/package-lock.json',
    '**/npm-shrinkwrap.json',
    '**/pnpm-lock.yaml',
    '**/pnpm-workspace.yaml',
    '**/yarn.lock',
    '**/bun.lockb',
    '**/bun.lock',
    '**/pyproject.toml',
    '**/uv.lock',
    '**/poetry.lock',
    '**/requirements*.txt',
    '**/Pipfile.lock',
    '.nvmrc',
    '.node-version',
    '.tool-versions',
  ]);
  assert.deepEqual(DEFAULTS.fullSuitePaths, config.fullSuitePaths);
});

test('REQ-CFG-3 keel.json accepts each test-scope field at a good value', () => {
  for (const testScope of [null, 'affected', 'runner', 'full']) assert.equal(load({ testScope }).testScope, testScope);
  const config = load({ regressionTests: ['test/smoke.test.js'], fullSuitePaths: ['deps/**'], fullSuiteOverFiles: 1 });
  assert.deepEqual(config.regressionTests, ['test/smoke.test.js']);
  assert.deepEqual(config.fullSuitePaths, ['deps/**']);
  assert.equal(config.fullSuiteOverFiles, 1);
});

test('REQ-CFG-3 a bad test-scope value fails the config load with an error naming the field', () => {
  const cases = [
    [{ testScope: 'some' }, /keel\.json: .*"testScope"/],
    [{ testScope: 1 }, /keel\.json: .*"testScope"/],
    [{ regressionTests: 'a' }, /keel\.json: .*"regressionTests"/],
    [{ regressionTests: [1] }, /keel\.json: .*"regressionTests"/],
    [{ fullSuitePaths: 'a' }, /keel\.json: .*"fullSuitePaths"/],
    [{ fullSuitePaths: null }, /keel\.json: .*"fullSuitePaths"/],
    [{ fullSuiteOverFiles: 0 }, /keel\.json: .*"fullSuiteOverFiles"/],
    [{ fullSuiteOverFiles: 1.5 }, /keel\.json: .*"fullSuiteOverFiles"/],
    [{ fullSuiteOverFiles: '50' }, /keel\.json: .*"fullSuiteOverFiles"/],
  ];
  for (const [cfg, re] of cases) assert.throws(() => load(cfg), re, JSON.stringify(cfg));
});

test('REQ-CFG-3 a card may set testScope: full; any other value is a card error naming the allowed value', () => {
  assert.equal(parseCard(CARD('testScope: full'), 'c.md').testScope, 'full');
  assert.equal(parseCard('# BUI-1: x\nkind: bug\nsize: S\ntestScope: full\n', 'c.md').testScope, 'full');
  // A card without the field has no key, so the card hash of existing cards is unchanged (REQ-RUN-17).
  assert.equal(Object.hasOwn(parseCard(CARD('paths: src/a.js'), 'c.md'), 'testScope'), false);
  for (const value of ['affected', 'runner', 'Full', ''])
    assert.throws(
      () => parseCard(CARD(`testScope: ${value}`), 'c.md'),
      (e) => e instanceof CardError && /testScope/.test(e.message) && /\bfull\b/.test(e.message),
      value,
    );
});

test('REQ-CFG-3 keel ship reads testScope: full on a member card and refuses any other value', () => {
  assert.equal(shipParseCard(CARD('testScope: full'), 'c.md').testScope, 'full');
  assert.equal(shipParseCard(CARD('paths: src/a.js'), 'c.md').testScope, null);
  assert.throws(() => shipParseCard(CARD('testScope: affected'), 'c.md'), /testScope.*\bfull\b/);
});

test('REQ-CFG-3 the train card has testScope: full when any member card has it, and only then', () => {
  const member = (branch, block) => ({ branch, title: branch, card: shipParseCard(CARD(block), `${branch}.md`) });
  const dir = tmp('ship-scope-');
  const full = combinedCard('t1', [member('a', 'paths: src/a.js'), member('b', 'testScope: full')], `${dir}/h1`, []);
  assert.match(full, /^testScope: full$/m);
  assert.equal(parseCard(full, 'train.md').testScope, 'full');
  assert.equal(shipParseCard(full, 'train.md').testScope, 'full');
  // A train of two members runs the full suite whatever its members ask (REQ-SHIP-41, owner decision 2026-12-21).
  const plain = combinedCard('t2', [member('a', 'paths: src/a.js'), member('c', 'paths: src/c.js')], `${dir}/h2`, []);
  assert.match(plain, /^testScope: full$/m);
});

test('REQ-CFG-3 a keel run card record with testScope: full keeps it in the card ship rebuilds from it', () => {
  const record = { title: 'BUI-1: scope', kind: 'feature', size: 'S', paths: ['src/a.js'], allowEdits: [], text: CARD('testScope: full') };
  const text = builtCardText({ ...record, testScope: 'full' });
  assert.equal(shipParseCard(text, 'r.json').testScope, 'full');
  assert.equal(parseCard(text, 'r.json').testScope, 'full');
  // A record without the field (every record keel run writes today) gets no testScope line, though its text had one.
  assert.equal(shipParseCard(builtCardText(record), 'r.json').testScope, null);
});
