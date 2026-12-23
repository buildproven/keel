// REQ-CI-1: keel's own CI checks every commit that lands on main, not only PR heads.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

// The lines of a top-level YAML block (`<key>:` at column 0), up to the next top-level key.
const block = (key) => {
  const lines = ci.split('\n');
  const start = lines.indexOf(`${key}:`);
  assert.ok(start >= 0, `ci.yml has no top-level "${key}:"`);
  const end = lines.findIndex((line, i) => i > start && /^\S/.test(line));
  return lines.slice(start + 1, end < 0 ? lines.length : end);
};

test('REQ-CI-1 ci.yml runs on push to main as well as on pull_request and workflow_dispatch', () => {
  const on = block('on');
  const events = on.filter((line) => /^ {2}\S/.test(line)).map((line) => line.trim().replace(/:.*$/, ''));
  assert.deepEqual(events.sort(), ['pull_request', 'push', 'workflow_dispatch']);
  const push = on.slice(on.indexOf('  push:') + 1).filter((line) => /^ {4}/.test(line));
  const branches = push.join('\n').match(/^ {4}branches:\s*\[([^\]]*)\]/m);
  assert.ok(branches, `push has no inline branches list: ${push.join(' | ')}`);
  assert.ok(
    branches[1]
      .split(',')
      .map((b) => b.trim().replace(/^['"]|['"]$/g, ''))
      .includes('main'),
    `push branches do not include main: ${branches[1]}`,
  );
});

test('REQ-CI-1 ci.yml cancels an older run only for pull requests and groups other runs by commit', () => {
  const concurrency = block('concurrency').join('\n');
  assert.match(concurrency, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m);
  assert.match(concurrency, /^ {2}group: ci-\$\{\{ github\.event\.pull_request\.number \|\| github\.sha \}\}$/m);
});

test('REQ-CI-1 ci.yml keeps the test job running npm test, lint, and format:check', () => {
  const jobs = block('jobs').join('\n');
  assert.match(jobs, /^ {2}test:$/m);
  for (const step of ['npm test', 'npm run lint', 'npm run format:check']) {
    assert.match(jobs, new RegExp(`^ {6}- run: ${step}$`, 'm'), `test job does not run ${step}`);
  }
});

test('REQ-CI-1 the ci.yml header comment says why the push run exists', () => {
  const header = ci.slice(0, ci.indexOf('\non:'));
  assert.match(header, /REQ-CI-1/);
  assert.match(header, /merged tree .*differ from every gated head/s);
});
