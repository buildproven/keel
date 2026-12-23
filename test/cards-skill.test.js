// REQ-SKILL-4: one feature built in more than one product shares one parent spec (BUI-2763; BUI-2376 and BUI-2377
// built daily tool-call counts from two cards and drifted apart, fix BUI-2760).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const SKILL = new URL('../skills/cards/SKILL.md', import.meta.url);

test('REQ-SKILL-4 the cards skill files one parent issue with [shared] lines that each product card copies word for word', () => {
  const text = readFileSync(SKILL, 'utf8').replace(/\s+/g, ' ');
  // The rule is one item of the Rules list: it ends where the next item (` - `) starts.
  const rule = /When one feature is built in more than one product repo[^]*?(?= - |$)/.exec(text)?.[0] ?? '';
  assert.ok(rule, 'the skill states the multi-product rule');
  assert.match(rule, /one parent issue/);
  assert.match(rule, /`\[shared\]`/);
  assert.match(rule, /sub-issue/);
  assert.match(rule, /word for word/);
  assert.match(rule, /keel check-card/);
});
