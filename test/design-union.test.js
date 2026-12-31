// REQ-TRACE-8: two branches that each add a requirement at the same place in docs/DESIGN.md merge into one train.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commit, g, tmp } from './helpers.js';

const root = new URL('../', import.meta.url);
const attributes = new URL('.gitattributes', root);
const LINE = '- **REQ-X-1** The first line.\n';

/** A repo with this repo's `.gitattributes`, and `docs/DESIGN.md` as `ours` and `theirs` each left it, merged. */
function merged(ours, theirs) {
  const dir = tmp();
  g(dir, 'init', '-q', '-b', 'main');
  g(dir, 'config', 'user.email', 't@example.com');
  g(dir, 'config', 'user.name', 't');
  const rules = existsSync(attributes) ? readFileSync(attributes, 'utf8') : '';
  commit(dir, { '.gitattributes': rules, 'docs/DESIGN.md': `# Design\n\n${LINE}\nEnd.\n` }, 'base');
  g(dir, 'switch', '-q', '-c', 'theirs');
  commit(dir, { 'docs/DESIGN.md': `# Design\n\n${theirs}\nEnd.\n` }, 'theirs');
  g(dir, 'switch', '-q', 'main');
  commit(dir, { 'docs/DESIGN.md': `# Design\n\n${ours}\nEnd.\n` }, 'ours');
  g(dir, 'merge', '-q', '--no-ff', '--no-edit', 'theirs');
  return readFileSync(join(dir, 'docs/DESIGN.md'), 'utf8');
}

test('REQ-TRACE-8 two branches that add a requirement at the same place merge, and both lines stay', () => {
  const text = merged(`${LINE}- **REQ-X-2** Ours.\n`, `${LINE}- **REQ-X-3** Theirs.\n`);
  for (const line of ['REQ-X-1', 'REQ-X-2', 'REQ-X-3']) assert.equal(text.split(`**${line}**`).length, 2, `${line} once in:\n${text}`);
});

test('REQ-TRACE-8 two edits of one requirement leave its ID twice, which REQ-TRACE-1 refuses', () => {
  const text = merged('- **REQ-X-1** Ours.\n', '- **REQ-X-1** Theirs.\n');
  assert.equal(text.split('**REQ-X-1**').length, 3, text);
});

test('REQ-TRACE-8 the module table names no requirement IDs, so a card that adds one changes no row', () => {
  const rows = readFileSync(new URL('docs/DESIGN.md', root), 'utf8').match(/^\| `(?:src|bin)\/.*$/gm);
  assert.ok(rows.length > 20, `parsed only ${rows.length} rows`);
  assert.deepEqual(
    rows.filter((row) => row.split('|').length !== 4 || /\b[A-Z]+-\d+/.test(row)),
    [],
  );
});
