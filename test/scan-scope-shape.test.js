import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outOfScope, testShape } from '../src/scan.js';

test('REQ-GATE-94 a bare directory in card paths covers the files under it', () => {
  // BUI-1756 wrote `paths: src/gate, src/doctor, src/init, test`; the cards skill writes directories bare.
  const changed = ['test/gate.test.js', 'test/fixtures/a/b.json', 'src/gate.js', 'testdata/x.json', 'src/gate/x.js'];
  assert.deepEqual(outOfScope(changed, ['test']), ['src/gate.js', 'testdata/x.json', 'src/gate/x.js']);
  assert.deepEqual(outOfScope(changed, ['./test/']), ['src/gate.js', 'testdata/x.json', 'src/gate/x.js']);
  // An exact file still matches itself, not a longer name; a glob keeps its own meaning.
  assert.deepEqual(outOfScope(['src/gate.js', 'src/gate.jsx', 'src/gate.js.map'], ['src/gate.js']), ['src/gate.jsx', 'src/gate.js.map']);
  assert.deepEqual(outOfScope(['test/a/b.js', 'test/c.js'], ['test/*']), ['test/a/b.js']);
  assert.deepEqual(outOfScope(['test/a.js'], []), []);
});

test('REQ-GATE-95 testShape does not count a RegExp .test call as a named test', () => {
  const shape = testShape(
    [
      "import { test } from 'node:test';",
      "test('real one', (t) => {",
      "  assert.ok(/a/.test('abc'));",
      '  assert.ok(PATTERN.test("x"));',
      "  assert.ok(new RegExp('b').test(`b`));",
      "  t.test('subtest', () => { assert.ok(1); });",
      '});',
      "test('pending');",
    ].join('\n'),
  );
  assert.deepEqual(shape.tests.sort(), ['pending', 'real one', 'subtest']);
});

test('REQ-GATE-96 a regex literal that starts with > at a line start or after a block is still a regex', () => {
  const shape = testShape(
    [
      "test('a', () => {",
      "/>'/.test(s) && assert.ok(1);",
      "  />'/gi.test(s) && assert.ok(3);",
      'if (x) {} />"/.exec(s);',
      '});',
      "test('b', () => { assert.ok(2); });",
    ].join('\n'),
  );
  assert.deepEqual(shape.tests, ['a', 'b']);
  assert.equal(shape.assertions, 3);
  // A JSX tag end after `}` or at a line start is not a regex, even with a later slash on the line.
  const jsx = testShape(
    [
      "test('jsx', () => { render(<A b={c} /></i>); expect(x).toBe('a/b'); });",
      '  />',
      "test('jsx two', () => { render(<A {...p}/>); assert.equal(y, 'c/d'); });",
    ].join('\n'),
  );
  assert.deepEqual(jsx.tests, ['jsx', 'jsx two']);
  assert.equal(jsx.assertions, 2);
});
