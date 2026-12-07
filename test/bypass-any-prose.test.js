import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findBypassMarkers } from '../src/scan.js';

const at = (...rows) => rows.map(([path, text], i) => ({ path, line: i + 1, text }));

test('REQ-GATE-87 prose any in comments and non-JS files is not a bypass marker', () => {
  // Real lines from gate receipts (BUI-2212, BUI-2215, BUI-2201, games scorecard) that failed `bypass`.
  const prose = at(
    ['src/lifescape/oauth.py', '# Optional: who may sign in. Unset or owner: the owner only; open: any GitHub login.'],
    ['tests/test_x.py', '"""BUI-2212: any GitHub user can sign in'],
    ['scorecard/visual.mjs', '// A count row has target 0: any failure fails it.'],
    ['app/server.ts', "/** The caller's subject: any signed-in subject in open mode */"],
    ['scripts/setup-machine.sh', '# REQ-SETUP-3: any other dangling skill link'],
    ['src/a.ts', '   * @param who: any user as any caller <any>'],
    ['README', 'x: any'],
    ['bin/run.js', '#!/usr/bin/env node: any args'],
    ['src/b.ts', '*/ // closes: any'],
    ['src/c.ts', '*'],
    ['lib/x.rb', 'y as any'],
  );
  assert.deepEqual(findBypassMarkers(prose), []);
});

test('REQ-GATE-88 code any and other markers are still found', () => {
  const marked = at(
    ['a.ts', 'const x: any = 1;'],
    ['a.tsx', 'y as any'],
    ['a.js', '// eslint-disable-next-line'],
    ['a.py', 'import os  # type: ignore'],
    ['a.py', 'import a  # noqa: E402'],
    ['a.mts', 'const m = new Map<any>();'],
    ['a.vue', 'function f(a: any) {}'],
    ['a.svelte', 'let v = w as any;'],
    ['a.cjs', 'const z = /** @type {*} */ (q); const k: any = 1'],
    ['a.ts', 'const s = "// not a comment"; let t: any;'],
    ['a.ts', '// @ts-ignore'],
    ['a.sh', 'git commit --no-verify'],
    ['a.ts', '/* eslint no-unused-vars: "off" */'],
    ['a.go', '//nolint'],
    ['a.ts', '  #cache: any = null;'],
    ['a.ts', '  *items(): Iterator<any> {'],
    ['a.ts', '  *[Symbol.iterator](): Iterator<any> {'],
    // A comment in front of code does not hide the code (review of BUI-2368).
    ['a.ts', '/**/ const x: any = 1;'],
    ['a.ts', '*/ let y: any;'],
    ['a.ts', '  * (a as any)'],
    ['a.ts', '/** @type {Foo} */ let w: any = q;'],
    ['a.ts', 'const u = "http://x"; const v = z as any;'],
    // A `/*` or `*/` inside a string is not a comment (second review of BUI-2368).
    ['a.ts', "const g = '**/*.ts'; const x: any = f(g);"],
    ['a.ts', 'const s = "/*"; let t: any; // */'],
    ['a.ts', "const g2 = ['src/*.ts'] as any;"],
    ['a.ts', "const k = 'a/*' + b + '*/c' as any;"],
    ['a.ts', 'const e = "say \\"/*\\""; let q: any;'],
  );
  const found = findBypassMarkers(marked);
  assert.deepEqual(
    found.map((f) => f.line),
    marked.map((m) => m.line),
  );
  assert.ok(found.every((f) => f.rule === 'bypass-marker'));
});
