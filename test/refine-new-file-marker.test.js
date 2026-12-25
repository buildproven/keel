// BUI-2738: the refine prompt and the cards skill tell a card author to mark each file the card creates new, in the
// forms REQ-LINEAR-44 accepts, so a refined or hand-written card is not deferred as missing on base.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cardFromIssue, markedNew } from '../src/linear.js';
import { refinePrompt } from '../src/refine.js';

const ISSUE = { id: 'BUI-1', title: 'Add a thing', description: 'Make it better.' };
const one = (text) => text.replace(/\s+/g, ' ');

test('REQ-LINEAR-32 the refine prompt tells the author to mark each new file in paths or in the card text', () => {
  const prompt = one(refinePrompt(ISSUE, null, 'no testable requirements'));
  assert.match(
    prompt,
    /Mark each file the card creates new: `<path> \(new\)` in the `paths` line, or "the new file `<path>`" in the card text/,
  );
  assert.match(prompt, /Never mark an `allowEdits` item new/);
  assert.match(prompt, /Keel defers a card whose exactly named path is not on the base and is not marked new/);
});

test('REQ-LINEAR-44 the cards skill names both new-file markers and the deferral of an unmarked new file', () => {
  const skill = one(readFileSync(new URL('../skills/cards/SKILL.md', import.meta.url), 'utf8'));
  assert.match(skill, /When `paths` names a file the card creates, mark it new/);
  assert.match(skill, /`paths: src\/\*\*, manifest\.json \(new\)`/);
  assert.match(skill, /"the new file `manifest\.json`"/);
  assert.match(skill, /Never mark an `allowEdits` item new/);
  assert.match(skill, /`keel poll` defers a card whose exactly named path is missing on the base and not marked new/);
});

test('REQ-LINEAR-44 each marker form the refine prompt names marks the path new, and an unmarked path is not', () => {
  const card = (paths, body) =>
    cardFromIssue({ id: 'BUI-2', title: 'Add a check', description: `${body}\n\n\`\`\`keel\nkind: feature\npaths: ${paths}\n\`\`\`\n` });
  assert.equal(markedNew(card('src/**, src/check.js (new)', 'Add it.'), 'src/check.js'), true, '`<path> (new)` in paths');
  assert.equal(
    markedNew(card('src/**, src/check.js', 'Put it in the new file `src/check.js`.'), 'src/check.js'),
    true,
    'the new file `<path>`',
  );
  assert.equal(markedNew(card('src/**, src/check.js', 'Put it in `src/check.js`.'), 'src/check.js'), false, 'unmarked');
});
