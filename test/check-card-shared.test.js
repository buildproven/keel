// REQ-CARD-26: a product card keeps every `[shared]` requirement of its parent issue (BUI-2763).
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { checkCard } from '../src/check-card.js';
import { linearHttpClient } from '../src/linear-http.js';
import { fixtureRepo, tmp } from './helpers.js';

const SHARED_A = 'REQ-USE-1: When a tool runs, the server shall count one call for the day. [shared]';
const SHARED_B = 'REQ-USE-2: When the database is down, the server shall answer 503 with a reason. [shared]';
const PARENT = `Daily tool-call counts in every product.\n\n## Requirements\n\n- ${SHARED_A}\n- ${SHARED_B}\n\n## Acceptance\n\n- [ ] tests.\n`;

const originalFetch = globalThis.fetch;
beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-check-shared-state-');
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.LINEAR_API_KEY;
});

/** An open issue `T-7` with the requirement lines `reqs` and `parent`, as `listIssues` returns it. */
const issue = (reqs, parent) => ({
  id: 'T-7',
  title: 'count tool calls',
  description: `Counts in lifescape.\n\n## Requirements\n\n${reqs}\n\n\`\`\`keel\nkind: feature\nsize: S\npaths: src/add.js\n\`\`\`\n`,
  priority: 2,
  createdAt: '2026-12-01',
  labels: ['Feature'],
  estimate: 2,
  blockedBy: [],
  parent,
});

/** The lines and exit code of `checkCard` on `T-7`, at HEAD of a fixture repo, with a fake Linear client. */
async function check(found) {
  const { dir } = fixtureRepo();
  const lines = [];
  const code = await checkCard({ repo: dir, base: 'HEAD', target: 'T-7', issues: async () => [found], log: (m) => lines.push(m) });
  return { code, lines };
}

test('REQ-CARD-26 a child card missing one [shared] line of its parent prints that line and exits 1', async () => {
  const { code, lines } = await check(
    issue(`- ${SHARED_A}\n- REQ-USE-3: lifescape shall show the count.`, { id: 'T-1', description: PARENT }),
  );
  assert.equal(code, 1, lines.join('\n'));
  assert.ok(lines.includes(`check-card T-7: shared requirement missing from parent T-1: ${SHARED_B}`), lines.join('\n'));
  assert.ok(!lines.some((l) => l.includes(`missing from parent T-1: ${SHARED_A}`)), lines.join('\n'));
  assert.ok(!lines.some((l) => l.includes(': pass ')), lines.join('\n'));
});

test('REQ-CARD-26 a child card with every [shared] line, extra spaces and a rewrapped line allowed, passes', async () => {
  const wrapped = SHARED_B.replace(' shall ', '\n  shall  ');
  const reqs = `* ${SHARED_A.replace(' ', '   ')}\n- ${wrapped}\n- REQ-USE-3: lifescape shall show the count.`;
  const { code, lines } = await check(issue(reqs, { id: 'T-1', description: PARENT }));
  assert.equal(code, 0, lines.join('\n'));
  assert.ok(!lines.some((l) => l.includes('shared requirement')), lines.join('\n'));
});

test('REQ-CARD-26 a [shared] line found only outside the child Requirements section still counts as missing', async () => {
  const found = issue(`- REQ-USE-3: lifescape shall show the count.`, { id: 'T-1', description: PARENT });
  found.description = `${SHARED_A}\n${SHARED_B}\n${found.description}`;
  const { code, lines } = await check(found);
  assert.equal(code, 1, lines.join('\n'));
  assert.equal(lines.filter((l) => l.includes('shared requirement missing from parent T-1')).length, 2, lines.join('\n'));
});

test('REQ-CARD-26 a parent with no [shared] line and an issue with no parent both pass', async () => {
  const plain = PARENT.replaceAll(' [shared]', '');
  for (const parent of [{ id: 'T-1', description: plain }, { id: 'T-1', description: null }, null, undefined]) {
    const { code, lines } = await check(issue('- REQ-USE-3: lifescape shall show the count.', parent));
    assert.equal(code, 0, `${JSON.stringify(parent)}\n${lines.join('\n')}`);
    assert.ok(!lines.some((l) => l.includes('shared requirement')), lines.join('\n'));
  }
});

test('REQ-CARD-26 a [shared] line outside the parent Requirements section is not a shared requirement', async () => {
  const parent = { id: 'T-1', description: `Context names ${SHARED_A}\n\n## Requirements\n\n- REQ-USE-9: x shall y.\n` };
  const { code, lines } = await check(issue('- REQ-USE-3: lifescape shall show the count.', parent));
  assert.equal(code, 0, lines.join('\n'));
});

test('REQ-CARD-26 listIssues asks Linear for the parent and maps it to { id, description }, else gives none', async () => {
  process.env.LINEAR_API_KEY = ['lin', 'api', 'test'].join('_');
  const bodies = [];
  const node = (identifier, parent) => ({
    identifier,
    title: 't',
    description: 'd',
    priority: 2,
    createdAt: '2026-12-01T00:00:00Z',
    estimate: 2,
    labels: { nodes: [] },
    parent,
  });
  globalThis.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    const nodes = [node('T-7', { identifier: 'T-1', description: PARENT }), node('T-8', null)];
    return { ok: true, json: async () => ({ data: { issues: { nodes } } }) };
  };
  const issues = await linearHttpClient().listIssues('lifescape');
  assert.match(bodies[0].query.replace(/\s+/g, ' '), /parent \{ identifier description \}/);
  assert.deepEqual(issues[0].parent, { id: 'T-1', description: PARENT });
  assert.ok(!('parent' in issues[1]), 'a top-level issue keeps the shape it had');
});
