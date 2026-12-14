// BUI-2483: DESIGN §5, the help text, and the cards skill state behavior that shipped without them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LINEAR_KEY_NAMES } from '../src/env.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const design = read('docs/DESIGN.md');

/** The one line of DESIGN §5 that defines `id`. */
const requirement = (id) => {
  const line = design.split('\n').find((l) => l.startsWith(`- **${id}** `));
  assert.ok(line, `${id} is not defined in DESIGN §5`);
  return line;
};

test('REQ-LINEAR-47 DESIGN REQ-LINEAR-7 and REQ-CLI-16, the poll help, and the README name every Linear key variable', () => {
  const help = spawnSync(process.execPath, ['bin/keel.js', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  const pollHelp = help.stdout.slice(help.stdout.indexOf('  keel poll '), help.stdout.indexOf('  keel check-card '));
  const readmePoll = read('README.md')
    .split('\n')
    .find((l) => l.startsWith('| `keel poll '));
  const places = {
    'REQ-LINEAR-7': requirement('REQ-LINEAR-7'),
    'REQ-CLI-16': requirement('REQ-CLI-16'),
    'keel --help poll': pollHelp.replace(/\s+/g, ' '),
    'README keel poll': readmePoll,
  };
  for (const [where, text] of Object.entries(places)) {
    for (const name of LINEAR_KEY_NAMES) assert.ok(text.includes(name), `${where} does not name ${name}`);
  }
});

test('REQ-GATE-18 DESIGN states that a double failure reports the first run, with the retry as a second note', () => {
  const text = requirement('REQ-GATE-18');
  assert.match(text, /A second failure fails the stage and reports the first run/);
  assert.match(text, /its timeout as `command-timeout`/);
  assert.match(text, /in the stage's `retry` field as a second note \(`keel: the retry \(REQ-GATE-18\) failed too/);
  assert.match(text, /stop every process listening on a TCP port whose working directory is in that checkout/);
});

test('REQ-GATE-74 DESIGN no longer calls a process outside the launcher group out of reach of the gate', () => {
  const text = requirement('REQ-GATE-74');
  assert.doesNotMatch(text, /is out of the launcher's reach/);
  assert.match(text, /the gate stops such a process only when it listens on a TCP port from inside the checkout \(REQ-GATE-18\)/);
});

test('REQ-SKILL-3 the cards skill tells the author to check a requirement ID is free in docs/DESIGN.md', () => {
  const text = read('skills/cards/SKILL.md').replace(/\s+/g, ' ');
  assert.match(text, /Before you name a requirement ID, check that it is free: search the repo's `docs\/DESIGN\.md`/);
  assert.match(text, /When it is already defined, take the next free number/);
});
