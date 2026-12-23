import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, parseCard } from '../src/config.js';
import { run, startTier } from '../src/run.js';
import { FIXTURE_TEST, commit, fixtureRepo, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const card = (paths) =>
  parseCard(`# T-95: document a variable\nkind: bug\nsize: S\npaths: ${paths}\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n`);

// The fake builder fixes add() with a regression test, then also writes the named env file.
const envTier = (file) => ({
  provider: 'exec',
  model: 'exec-good',
  effort: 'low',
  command: ['sh', '-c', `node "$0" good && printf 'API_URL=\\n' > ${file}`, FAKE],
  family: 'exec',
});

// The repo's own config through loadConfig, so a keel.json `protected` (or its absence) counts.
function config(dir, file, policy = {}) {
  const keel = { checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST, review: false, ...policy };
  commit(dir, { 'keel.json': `${JSON.stringify(keel)}\n` }, 'policy');
  return {
    ...loadConfig(dir, 'HEAD'),
    lastResort: [],
    startTier: { L: 0, protected: 1 },
    tiers: [envTier(file), envTier(file)],
  };
}

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

test('REQ-RUN-95 a .env.example-only change is not protected by default', () => {
  const { dir } = fixtureRepo();
  const c = config(dir, '.env.example');
  for (const p of ['.env.example', 'apps/web/.env.sample', 'config/.env.template'])
    assert.equal(startTier(card(p), c), 0, `${p} must not raise the start tier`);
  const r = run({ repo: dir, card: card('src/**, test/**, .env.example'), config: c });
  assert.equal(r.pass, true);
  assert.equal(r.tier, 0);
  assert.equal(r.needsReview, false, 'a placeholder env file must not make the PR a review draft');
});

test('REQ-RUN-95 a keel.json that sets protected keeps its own .env* glob over placeholders', () => {
  const { dir } = fixtureRepo();
  const c = config(dir, '.env.example', { protected: ['**/.env*'] });
  assert.equal(startTier(card('.env.example'), c), 1);
  const r = run({ repo: dir, card: card('src/**, test/**, .env.example'), config: c });
  assert.equal(r.pass, true);
  assert.equal(r.needsReview, true);
});

test('REQ-RUN-96 .env and .env.local stay protected', () => {
  const { dir } = fixtureRepo();
  const c = config(dir, '.env.local');
  for (const p of ['.env', '.env.local', 'apps/web/.env.production', '.envrc', 'src/.env.example.local'])
    assert.equal(startTier(card(p), c), 1, `${p} must stay protected`);
  const r = run({ repo: dir, card: card('src/**, test/**, .env.local'), config: c });
  assert.equal(r.pass, true);
  assert.equal(r.needsReview, true, 'a real env file still needs human review');
});
