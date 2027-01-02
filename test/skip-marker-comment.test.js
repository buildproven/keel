import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findSkipMarkers, testShape } from '../src/scan.js';

// Built from parts, so the gate's own skip-marker check does not read this file as focused or skipped.
const FIT = `f${'it'}`;
const FDESCRIBE = `f${'describe'}`;
const XIT = `x${'it'}`;
const XDESCRIBE = `x${'describe'}`;

const at = (...rows) => rows.map(([path, text], i) => ({ path, line: i + 1, text }));
const lines = (found) => found.map((f) => f.line);

test('REQ-GATE-125 a focus or skip call named only in a JS/TS comment is not a marker', () => {
  const clean = at(
    // The line from BUI-2825 that failed the gate.
    ['tests/a.test.ts', `  // a.${FIT} was deleted; c.${FIT} (strict check is false) arrived after the stack.`],
    ['tests/a.test.ts', `// the ${FIT} (strict) check is false`],
    ['tests/a.test.ts', `expect(x).toBe(1); // then ${XIT}(…) was removed`],
    ['tests/a.test.ts', `/* ${FDESCRIBE}( */ run();`],
    ['tests/a.test.js', `   * ${FIT} (strict) is what the caller asks for`],
    ['tests/a.test.mjs', `*/ // ${FIT}(`],
  );
  assert.deepEqual(findSkipMarkers(clean), []);
});

test('REQ-GATE-125 a focus or skip call in code is still a marker', () => {
  const marked = at(
    ['a.test.ts', `${FIT}('a', () => {});`],
    ['a.test.ts', `  ${FDESCRIBE} ('a', () => {});`],
    ['a.test.js', `${XIT}('a', () => {}); // why`],
    ['a.test.ts', `/* why */ ${FIT}('a', () => {});`],
    ['a.test.ts', `*/ ${FIT}('a', () => {});`],
    ['a.test.ts', `const u = 'http://x'; ${FIT}('a', () => {});`],
    ['a.test.ts', `const g = '**/*.ts'; ${FIT}('a', () => {});`],
    // An escaped slash in a regex literal does not open a comment.
    ['a.test.ts', `if (/^http:\\/\\//.test(u)) ${FIT}('a', () => {});`],
    // `//` is not a comment in every language, so other files are read whole.
    ['tests/test_a.py', `n = a // 2; ${FIT}(n)`],
    ['spec/a_spec.rb', `${XIT}('a') { }`],
    // A receiver does not exempt a call: each of these focuses or skips.
    ['spec/a_spec.rb', `RSpec.${FDESCRIBE}(User) do`],
    ['spec/a_spec.rb', `RSpec.${XDESCRIBE}("User") do`],
    ['a.test.ts', `globalThis.${FIT}('a', () => {});`],
    ['a.test.js', `jasmine.getEnv().${FIT}('a', () => {});`],
  );
  assert.deepEqual(
    lines(findSkipMarkers(marked)),
    marked.map((m) => m.line),
  );
});

test('REQ-GATE-125 testShape counts no focus call in a comment of a JS/TS file', () => {
  const base = `test('a', () => {\n  assert.ok(1);\n});\n`;
  const noted = `// the ${FIT} (strict) check\n${base}`;
  assert.equal(testShape(noted, 'tests/a.test.ts').skips, 0);
  assert.equal(testShape(`${FIT}('b', () => {});\n${base}`, 'tests/a.test.ts').skips, 1);
});
