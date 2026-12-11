import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gate } from '../src/gate.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

process.env.KEEL_STATE_DIR = tmp('keel-state-');

// Fixture sources are built from parts: a line that starts with a test call in this file would read as a test title
// (REQ-TRACE-1).
const src = (...lines) => `${lines.join('\n')}\n`;
const HEAD = ["import assert from 'node:assert';", "import { it } from 'node:test';", "import { add } from '../src/add.js';"];
const one = (title, sum) => [`it('${title}', () => {`, `  assert.strictEqual(add(5, 3), ${sum});`, '});'];

test('REQ-GATE-91 renames pair as a whole: a first rename that fits two new titles leaves the one the second rename needs', () => {
  // The card text has the words "c" and "8", not "a". "a 1" may become "c 8" or "a 8"; "c 2" may become only "c 8".
  // Taking "c 8" for "a 1" first, as it comes first in the head file, would leave "c 2" with no new title.
  const { dir, base } = fixtureRepo({
    'src/add.js': 'export const add = (a, b) => a - b;\n',
    'test/add.test.js': src(...HEAD, ...one('a 1', 2), ...one('c 2', 2)),
  });
  commit(dir, {
    'src/add.js': 'export const add = (a, b) => a + b;\n',
    'test/add.test.js': src(...HEAD, ...one('c 8', 8), ...one('a 8', 8)),
  });
  const card = {
    id: 'c1',
    kind: 'bug',
    size: 'S',
    paths: [],
    allowEdits: ['test/add.test.js'],
    approvedEdits: ['test/add.test.js'],
    acceptance: [],
    heldOut: null,
    text: '# c1\n\n- REQ-ADD-1: c shall be 8.\n',
  };
  const r = gate({ repo: dir, base, card, config: fixtureConfig({ testFilesCommand: null }) });
  const locked = r.results.find((x) => x.name === 'locked');
  assert.equal(locked.pass, true, JSON.stringify(locked.problems));
  assert.match(locked.relaxed[0].proof, /renamed "a 1" to "a 8", "c 2" to "c 8", which the card names/);
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 1));
});
