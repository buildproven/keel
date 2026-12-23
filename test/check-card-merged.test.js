import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { checkCard } from '../src/check-card.js';
import { commit, fixtureRepo, g, tmp } from './helpers.js';

const BIN = new URL('../bin/keel.js', import.meta.url).pathname;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-check-merged-state-');
});

const KEEL_BLOCK = '```keel\nkind: feature\nsize: S\npaths: src/add.js\n```';
const issue = (id) => ({
  id,
  title: `issue ${id}`,
  description: `- REQ-ADD-1: add shall sum.\n\n${KEEL_BLOCK}\n`,
  priority: 2,
  createdAt: '2026-12-01',
  labels: ['Feature'],
  estimate: null,
  blockedBy: [],
});

/** A fixture repo whose origin's main holds `feat: x (#4)` with body `Closes T-7`. */
function originRepo() {
  const { dir } = fixtureRepo();
  const remote = tmp('keel-check-merged-remote-');
  g(remote, 'init', '-q', '--bare');
  g(dir, 'remote', 'add', 'origin', remote);
  const sha = commit(dir, { 'src/x.js': 'export const x = 1;\n' }, 'feat: x (#4)\n\nCloses T-7');
  g(dir, 'push', '-q', 'origin', 'main');
  return { dir, sha };
}

test('REQ-CARD-25 check-card <ID> says the issue is already merged on base and exits 1', async () => {
  const { dir, sha } = originRepo();
  const lines = [];
  const issues = async () => [issue('T-7'), issue('T-8')];
  assert.equal(await checkCard({ repo: dir, base: 'origin/main', target: 'T-7', issues, log: (m) => lines.push(m) }), 1);
  assert.ok(lines.includes(`check-card T-7: already merged on base in ${sha.slice(0, 7)} (feat: x (#4))`), lines.join('\n'));
  assert.ok(!lines.some((l) => / pass /.test(l)), 'no pass line');
  const other = [];
  assert.equal(await checkCard({ repo: dir, base: 'origin/main', target: 'T-8', issues, log: (m) => other.push(m) }), 0);
  assert.ok(!other.some((l) => /already merged/.test(l)), other.join('\n'));
});

const DESIGN = '# Design\n\n## 5\n\n- **REQ-GATE-1** The gate shall gate.\n- **REQ-GATE-2** The gate shall report.\n';

/** `keel check-card <file>` at HEAD of a repo with `files`, for a card with `body`. */
function check(files, body, reqFile = 'docs/DESIGN.md') {
  const { dir } = fixtureRepo({ 'src/add.js': 'export const add = (a, b) => a + b;\n', ...files });
  const file = join(tmp('keel-check-merged-card-'), 'BUI-9.md');
  writeFileSync(file, `# BUI-9: gate more\nkind: feature\nsize: S\npaths: src/add.js, ${reqFile}\n\n${body}\n`);
  return spawnSync(process.execPath, [BIN, 'check-card', file, '--repo', dir, '--base', 'HEAD'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
}

const WARNING = (id) =>
  `keel: check-card BUI-9: warning: ${id} is already defined on base: renumber it, or say the card changes that requirement`;

test('REQ-CARD-25 a card requirement that docs/DESIGN.md on base already defines prints a warning, and exits 0', () => {
  const r = check(
    { 'docs/DESIGN.md': DESIGN },
    '## Requirements\n\n- REQ-GATE-1: When x, the gate shall y.\n- REQ-GATE-3: When z, the gate shall w.',
  );
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stderr.trim().split('\n');
  assert.ok(lines.includes(WARNING('REQ-GATE-1')), r.stderr);
  assert.ok(!r.stderr.includes(WARNING('REQ-GATE-3')), 'an ID base does not define is not warned');
  assert.match(lines.at(-1), /check-card BUI-9: pass/);
});

test('REQ-CARD-25 REQUIREMENTS.md is read too, and only IDs the Requirements section defines are judged', () => {
  const reqs = '# Requirements\n\n- **REQ-GATE-1** one.\n- **REQ-GATE-2** two.\n';
  const r = check(
    { 'REQUIREMENTS.md': reqs },
    '## Requirements\n\n* REQ-GATE-2: When x, the gate shall y. It keeps REQ-GATE-1 as is.\n\n## Acceptance\n\n- REQ-GATE-1: a test.',
    'REQUIREMENTS.md',
  );
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.includes(WARNING('REQ-GATE-2')), r.stderr);
  assert.ok(!r.stderr.includes(WARNING('REQ-GATE-1')), 'a mention or an Acceptance line is not a definition');
});

test('REQ-CARD-25 with no ID already defined, check-card output is unchanged', () => {
  const r = check({ 'docs/DESIGN.md': DESIGN }, '## Requirements\n\n- REQ-GATE-3: When x, the gate shall y.');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /already defined/);
});
