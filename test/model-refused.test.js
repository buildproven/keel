// REQ-RUN-100, REQ-CLI-25: a model Codex stopped serving is named at once, and never takes a second attempt.
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, parseCard } from '../src/config.js';
import { codexModelAdvice } from '../src/doctor.js';
import { run, skipRefused } from '../src/run.js';
import { runWorker } from '../src/workers.js';
import { fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const card = parseCard('# T-100: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const refusal = (model) => `The '${model}' model is not supported when using Codex with a ChatGPT account.`;
const CODEX = { provider: 'codex', model: 'gone-1', effort: 'high' };
const path = process.env.PATH;
after(() => {
  process.env.PATH = path;
});
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

/** A `codex` first on PATH that prints these JSONL events (as Codex 0.179.0 does) and exits with `code`. */
function stubCodex(events, code) {
  const bin = tmp('keel-bin-');
  const lines = events.map((e) => JSON.stringify(e)).join('\n');
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(lines)});\nprocess.exitCode = ${code};\n`);
  chmodSync(join(bin, 'codex'), 0o755);
  process.env.PATH = `${bin}${delimiter}${path}`;
}
const REFUSED = [
  { type: 'thread.started', thread_id: 't1' },
  { type: 'turn.started' },
  { type: 'error', message: refusal('gone-1') },
  { type: 'turn.failed', error: { message: refusal('gone-1') } },
];
const scripted = (modes, model) => {
  const file = join(tmp('keel-script-'), 'script.json');
  writeFileSync(file, JSON.stringify(modes));
  return { provider: 'exec', model, effort: 'high', command: ['node', FAKE, 'script', file] };
};

test('REQ-RUN-100 the refusal of a model is its own failure class, with the fix as its output', () => {
  stubCodex(REFUSED, 1);
  const w = runWorker(CODEX, 'p', tmp('keel-w-'), DEFAULTS);
  assert.equal(w.status, 'model-refused');
  assert.equal(w.output, 'codex does not offer gone-1 to this sign-in; name another model in `tiers`');
});

test('REQ-RUN-100 the same words in the text of a model do not count', () => {
  const said = { type: 'item.completed', item: { type: 'agent_message', text: refusal('gone-1') } };
  stubCodex([said, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }], 0);
  assert.equal(runWorker(CODEX, 'p', tmp('keel-w-'), DEFAULTS).status, 'ok');
  stubCodex([said, { type: 'error', message: `a test printed: ${refusal('gone-1')}` }], 1);
  assert.equal(runWorker(CODEX, 'p', tmp('keel-w-'), DEFAULTS).status, 'error');
});

test('REQ-RUN-100 the next attempt goes back to the best tier that can run', () => {
  stubCodex(REFUSED, 1);
  const { dir } = fixtureRepo();
  const log = [];
  const config = fixtureConfig({ tiers: [scripted(['crash', 'good'], 'cheap'), CODEX], learnStart: false, maxAttempts: 3 });
  const r = run({ repo: dir, card, config, log: (m) => log.push(m) });
  assert.equal(r.pass, true, `${r.failure}\n${log.join('\n')}`);
  assert.ok(
    log.some((l) => /^tier 1: codex does not offer gone-1/.test(l)),
    log.join('\n'),
  );
});

test('REQ-RUN-100 with no other tier the run stops as config and names the model', () => {
  stubCodex(REFUSED, 1);
  const { dir } = fixtureRepo();
  const r = run({ repo: dir, card, config: fixtureConfig({ tiers: [CODEX], learnStart: false, startTier: { L: 0, protected: 0 } }) });
  assert.equal(r.stopped, 'config');
  assert.match(r.failure, /codex does not offer gone-1/);
});

test('REQ-RUN-100 the tier choice skips refused tiers and reserved providers, and stays at or above the floor', () => {
  const tiers = [{ provider: 'a' }, { provider: 'b' }, { provider: 'c' }];
  const none = new Map();
  assert.equal(skipRefused(tiers, 1, 0, none, new Set([2])), 1, 'a tier that can run is kept');
  assert.equal(skipRefused(tiers, 1, 0, none, new Set([1])), 2, 'the next one above');
  assert.equal(skipRefused(tiers, 2, 0, none, new Set([2])), 1, 'else the highest below');
  assert.equal(skipRefused(tiers, 2, 0, new Map([['b', 'week']]), new Set([2])), 0, 'not a reserved provider');
  assert.equal(skipRefused(tiers, 2, 2, none, new Set([2])), null, 'nothing below the floor');
  assert.equal(skipRefused(tiers, null, 0, none, new Set([2])), null);
});

test('REQ-CLI-25 doctor warns when Codex does not list the model of a codex tier', () => {
  const file = join(tmp('keel-codex-'), 'models_cache.json');
  const config = { tiers: [{ provider: 'claude', model: 'x' }, CODEX] };
  assert.deepEqual(codexModelAdvice(config, file), [], 'no file, nothing to say');
  const models = [
    { slug: 'new-1', visibility: 'list' },
    { slug: 'inner', visibility: 'hide' },
  ];
  writeFileSync(file, JSON.stringify({ models }));
  assert.deepEqual(codexModelAdvice(config, file), ['codex does not list tier model gone-1, so every attempt on it fails; it lists new-1']);
  writeFileSync(file, JSON.stringify({ models: [...models, { slug: 'gone-1', visibility: 'hide' }] }));
  assert.deepEqual(codexModelAdvice(config, file), []);
  writeFileSync(file, JSON.stringify({ models: [] }));
  assert.deepEqual(codexModelAdvice(config, file), []);
  writeFileSync(file, '{');
  assert.match(codexModelAdvice(config, file)[0], /is not JSON/);
});
