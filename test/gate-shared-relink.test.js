import assert from 'node:assert/strict';
import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { FIXTURE_TEST, commit, fixtureConfig, fixtureRepo, tmp, write } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const card = (header) => parseCard(`# T-1: test card\n${header}\n`);

test('REQ-GATE-111: a linked shareDir a check deleted is linked again before the next head stage', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { 'docs/note.md': 'a note\n' });
  // The repo's own dependency dir, untracked, which the gate links into its head checkout (REQ-GATE-16).
  write(dir, { 'node_modules/marker.txt': 'installed\n', '.git/info/exclude': 'node_modules/\n' });
  const held = tmp('keel-held-');
  write(held, { 'test/held.test.js': "import assert from 'node:assert';\nassert.ok(true);\n" });
  const receipt = gate({
    repo: dir,
    base,
    card: card(`kind: chore\nsize: M\nheldOut: ${held}`),
    config: fixtureConfig({
      // The check removes the link (only the symlink: `rm` without -r does not follow it).
      checks: { test: `test -e node_modules/marker.txt && rm node_modules && ${FIXTURE_TEST}` },
      heldOutCommand: `test -e node_modules/marker.txt && ${FIXTURE_TEST}`,
    }),
  });
  assert.equal(receipt.pass, true, JSON.stringify(receipt.results, null, 2));
  assert.deepEqual(
    receipt.results.map((x) => x.name).filter((n) => ['test', 'held-out'].includes(n)),
    ['test', 'held-out'],
  );
  // The repo's own dir is untouched; only the checkout's link was removed and made again.
  assert.ok(existsSync(join(dir, 'node_modules', 'marker.txt')));
  assert.ok(lstatSync(join(dir, 'node_modules')).isDirectory());
});
