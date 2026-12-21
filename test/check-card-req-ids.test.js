import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fixtureRepo, tmp } from './helpers.js';

// machine-setup, 2026-12-21: check-card passed BUI-2677 (`REQ-SETUP-DRIFT-1..3`) and BUI-2671 (`REQ-CI-gated …` titles,
// REQUIREMENTS.md not in paths), and both builds stopped blocked on test/trace.test.js, which reads REQUIREMENTS.md.

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;
const REQS =
  '# Requirements\n\n- **REQ-SETUP-1** setup runs.\n- **REQ-SETUP-2** setup checks.\n- **REQ-TRACE-1** every test names a listed ID.\n';
const TRACE = "import { readFileSync } from 'node:fs';\nreadFileSync('REQUIREMENTS.md', 'utf8');\n";

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const repo = (files = {}) => fixtureRepo({ 'REQUIREMENTS.md': REQS, 'test/trace.test.js': TRACE, 'scripts/x.mjs': 'x\n', ...files }).dir;
const check = (dir, body, paths = 'scripts/x.mjs, test/x.test.js (new)') => {
  const file = join(tmp('keel-card-'), 'BUI-9.md');
  writeFileSync(file, `# BUI-9: drift\nkind: feature\nsize: S\npaths: ${paths}\n\n${body}\n`);
  return spawnSync(process.execPath, [BIN, 'check-card', file, '--repo', dir, '--base', 'HEAD'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
};
const card = (ids) =>
  `## Requirements\n\n${ids.map((id) => `* ${id}: x shall y.`).join('\n')}\n\n## Acceptance\n\n${ids.map((id) => `* \`test/x.test.js\`: \`${id} x does y\``).join('\n')}`;

test('REQ-CARD-24 check-card fails a requirement or test ID whose shape no requirement ID on base has', () => {
  const dir = repo();
  for (const id of ['REQ-SETUP-DRIFT-1', 'REQ-CI-gated']) {
    const r = check(dir, card([id]), 'scripts/x.mjs, test/x.test.js (new), REQUIREMENTS.md');
    assert.equal(r.status, 1, `${id}: ${r.stderr}`);
    assert.ok(r.stderr.includes(`${id} does not have the shape of the requirement IDs in REQUIREMENTS.md (REQ-<WORD>-<n>`), r.stderr);
  }
  assert.equal(check(dir, card(['REQ-DRIFT-1']), 'scripts/x.mjs, test/x.test.js (new), REQUIREMENTS.md').status, 0);
});

test('REQ-CARD-24 check-card fails new requirement IDs when a test reads the requirements file and the card cannot list them', () => {
  const dir = repo();
  const r = check(dir, card(['REQ-DRIFT-1', 'REQ-DRIFT-2']));
  assert.equal(r.status, 1, r.stderr);
  assert.ok(
    r.stderr.includes('REQ-DRIFT-1, REQ-DRIFT-2 are not in REQUIREMENTS.md, and test/trace.test.js reads it; add REQUIREMENTS.md to paths'),
    r.stderr,
  );
  assert.equal(check(dir, card(['REQ-SETUP-1'])).status, 0, 'a listed ID needs no edit of the file');
  assert.equal(check(dir, card(['REQ-DRIFT-1']), 'scripts/x.mjs, test/x.test.js (new)\nallowEdits: REQUIREMENTS.md').status, 0);
});

test('REQ-CARD-24 with no test that reads the requirements file a new ID is a warning; mixed ID shapes on base skip the shape check', () => {
  const dir = repo({ 'test/trace.test.js': 'ok\n' });
  const r = check(dir, card(['REQ-DRIFT-1']));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.includes('warning: REQ-DRIFT-1 is not in REQUIREMENTS.md; add REQUIREMENTS.md to paths'), r.stderr);
  const mixed = repo({ 'REQUIREMENTS.md': `${REQS}- **REQ-RUN-46a** a sub-requirement.\n` });
  assert.equal(check(mixed, card(['REQ-SETUP-DRIFT-1']), 'scripts/x.mjs, REQUIREMENTS.md').status, 0);
  assert.equal(
    check(fixtureRepo().dir, card(['REQ-ODD-shape']), 'src/add.js, test/x.test.js (new)').status,
    0,
    'a repo with no requirement IDs has no rule',
  );
});

test('REQ-CARD-24 a requirement ID the card only mentions (context, a quote, a bare reference) is not checked', () => {
  // keel gate review, 2026-12-21: a card whose context names machine-setup `REQ-SETUP-25`, or quotes `REQ-X: any other`.
  const dir = repo();
  const body = [
    'machine-setup `REQ-SETUP-25` sets the token; the scan flags prose like:',
    '',
    '- REQ-X: any other',
    '',
    card(['REQ-SETUP-1']),
    '* The REQ-AREA-n placeholder and `REQ-GATE-56` stay as they are.',
  ].join('\n');
  const r = check(dir, body);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /REQ-X|REQ-SETUP-25|REQ-GATE-56|REQ-AREA/);
});

test('REQ-CARD-24 a card with no paths may already edit the requirements file, so a new ID passes', () => {
  // keel gate review, 2026-12-21: an empty paths turns the scope stage off, as uncoveredTraceability treats it.
  const dir = repo();
  const file = join(tmp('keel-card-'), 'BUI-9.md');
  writeFileSync(file, `# BUI-9: drift\nkind: feature\nsize: S\n\n${card(['REQ-DRIFT-1'])}\n`);
  const r = spawnSync(process.execPath, [BIN, 'check-card', file, '--repo', dir, '--base', 'HEAD'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /REQ-DRIFT-1/);
});
