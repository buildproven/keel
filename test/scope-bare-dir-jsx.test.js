import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { gate } from '../src/gate.js';
import { cardLease } from '../src/lease.js';
import { testShape } from '../src/scan.js';
import { commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

test('REQ-GATE-96 a JSX tag end stays JSX when a later slash on the line ends an unbalanced body or one followed by }', () => {
  const shape = testShape(
    [
      "test('x', () => { const el = <A b={c} /> ; expect(a/d).toBe(1); assert.ok(x); });",
      "test('y', () => { const el = <A b={c} /> {expect(x) / i}; });",
    ].join('\n'),
  );
  assert.deepEqual(shape.tests, ['x', 'y']);
  assert.equal(shape.assertions, 3);
  // A regex whose body closes its own groups is still a regex.
  const re = testShape(["test('z', () => {", '/>(\'|")/.test(s) && assert.ok(1);', '});'].join('\n'));
  assert.deepEqual(re.tests, ['z']);
  assert.equal(re.assertions, 1);
});

const WORKFLOW = 'name: q\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';

test('REQ-GATE-94 a bare directory in paths names the workflow files under it (REQ-GATE-43)', () => {
  const path = '.github/workflows/quality.yml';
  const config = fixtureConfig({ checks: {}, testCommand: 'npm test' });
  const card = (paths) => ({
    id: 'c1',
    kind: 'chore',
    size: 'S',
    paths,
    allowEdits: [],
    acceptance: [],
    heldOut: null,
    text: '# c1\n\nFix CI.\n',
  });
  const { dir, base } = fixtureRepo({ [path]: WORKFLOW });
  commit(dir, { [path]: `${WORKFLOW}      - run: npm run audit\n` });
  const ok = gate({ repo: dir, base, card: card(['.github/workflows']), config });
  assert.equal(ok.pass, true, JSON.stringify(ok.results));
  assert.equal(ok.results.find((r) => r.name === 'locked').relaxed[0].path, path);
  const other = gate({ repo: dir, base, card: card(['.github/work']), config });
  assert.equal(other.pass, false);
});

test('REQ-GATE-94 a bare directory in paths leases the files under it (REQ-LEASE-2)', () => {
  const { dir } = fixtureRepo();
  g(dir, 'checkout', '-q', '-b', 'keel/A');
  commit(dir, { 'src/x.js': 'export const x = 1;\n' }, 'feat: x');
  g(dir, 'checkout', '-q', 'main');
  const key = `${basename(dir)}-test-A`;
  g(dir, 'worktree', 'add', '-q', join(process.env.KEEL_STATE_DIR, 'worktrees', key), 'keel/A');
  mkdirSync(join(process.env.KEEL_STATE_DIR, 'locks', key), { recursive: true });
  writeFileSync(join(process.env.KEEL_STATE_DIR, 'locks', key, 'pid'), String(process.pid));
  const lease = (paths) => cardLease(dir, 'main', { id: 'B', paths }, () => {});
  assert.deepEqual(lease(['src']), [{ branch: 'keel/A', files: ['src/x.js'] }]);
  assert.deepEqual(lease(['./src/']), [{ branch: 'keel/A', files: ['src/x.js'] }]);
  assert.deepEqual(lease(['lib']), []);
});
