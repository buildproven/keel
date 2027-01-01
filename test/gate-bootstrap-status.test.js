import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateDescription } from '../src/status.js';

const review = { name: 'review', pass: true, reviewer: 'exec/x/high', problems: [] };

test('REQ-CLI-29 a passing bootstrap receipt says bootstrap: first keel.json before the review text', () => {
  const receipt = { pass: true, bootstrap: true, results: [review] };
  assert.equal(gateDescription(receipt, { review: true }), 'passed; bootstrap: first keel.json; review by exec/x/high');
  assert.equal(
    gateDescription({ ...receipt, results: [] }, { review: false }),
    'passed; bootstrap: first keel.json; review off in keel.json',
  );
});

test('REQ-CLI-29 a bootstrap receipt with a test scope keeps scope: <mode> in the description', () => {
  const tests = { name: 'tests', pass: true, problems: [], scope: { mode: 'full', trigger: 'no-files-command' } };
  const receipt = { pass: true, bootstrap: true, results: [tests, review] };
  assert.equal(
    gateDescription(receipt, { review: true }),
    'passed; bootstrap: first keel.json; scope: full (no-files-command); review by exec/x/high',
  );
  const long = {
    ...receipt,
    results: [{ ...tests, scope: { mode: 'full', trigger: 'full-suite-path', path: `${'d/'.repeat(60)}x.json` } }, review],
  };
  const cut = gateDescription(long, { review: true });
  assert.ok(cut.length <= 140, cut);
  assert.match(cut, /^passed; bootstrap: first keel\.json; scope: full \(full-suite-path: …/);
});

test('REQ-CLI-29 a receipt without bootstrap, or a failed bootstrap receipt, keeps the description it had', () => {
  assert.equal(gateDescription({ pass: true, results: [review] }, { review: true }), 'passed; review by exec/x/high');
  assert.equal(gateDescription({ pass: true, bootstrap: false, results: [review] }, { review: true }), 'passed; review by exec/x/high');
  const failed = { pass: false, bootstrap: true, results: [{ name: 'static', pass: false, problems: [{ rule: 'scope' }] }] };
  assert.equal(gateDescription(failed, { review: true }), 'failed at static: scope');
});
