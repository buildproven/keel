import assert from 'node:assert/strict';
import { test } from 'node:test';
// Namespace import: on the code before BUI-2523, a missing export fails only its own test.
import * as doctors from '../src/doctor.js';
import { fixtureConfig, fixtureRepo, tmp, write } from './helpers.js';

// REQ-SLOT-5: the gate caps each test run at its core share with KEEL_TEST_WORKERS (and PYTEST_XDIST_AUTO_NUM_WORKERS
// for `-n auto`), but a literal worker count in the command, or a vitest or jest config that never reads the cap,
// still starts one worker per core. The doctor names both.

const VITEST_READS = 'export default { test: { maxWorkers: Number(process.env.KEEL_TEST_WORKERS) || undefined } };\n';
const VITEST_IGNORES = 'export default { test: { environment: "node" } };\n';

/** The advice lines of `testWorkerAdvice` for `config` in a fresh dir holding `files`. */
const advise = (files, over) => {
  assert.equal(typeof doctors.testWorkerAdvice, 'function', 'doctor.js exports testWorkerAdvice');
  const dir = tmp('keel-workers-');
  write(dir, { 'package.json': '{}\n', ...files });
  return doctors.testWorkerAdvice(fixtureConfig(over), dir);
};
const flagLines = (lines) => lines.filter((l) => /above the gate's core share/.test(l));
const configLines = (lines) => lines.filter((l) => /does not read KEEL_TEST_WORKERS/.test(l));

test('REQ-SLOT-5 keel doctor warns when testCommand runs vitest with --maxWorkers=16 and names the flag', () => {
  const { dir, base } = fixtureRepo({ 'vitest.config.ts': VITEST_READS });
  const config = fixtureConfig({ checks: {}, testCommand: 'vitest run --maxWorkers=16' });
  const advice = doctors
    .doctor({ repo: dir, base, config })
    .filter((r) => r.kind === 'advice')
    .map((r) => r.output);
  const flag = flagLines(advice);
  assert.equal(flag.length, 1, JSON.stringify(advice));
  assert.match(flag[0], /--maxWorkers 16/);
  assert.match(flag[0], /core share of 2/);
  assert.deepEqual(configLines(advice), [], 'the config reads KEEL_TEST_WORKERS');
});

test('REQ-SLOT-5 a worker flag at or under the cap gives no warning; the cap follows gateCores', () => {
  assert.deepEqual(flagLines(advise({ 'vitest.config.ts': VITEST_READS }, { testCommand: 'vitest run --maxWorkers=2' })), []);
  assert.deepEqual(flagLines(advise({ 'vitest.config.ts': VITEST_READS }, { testCommand: 'vitest run --maxWorkers 4', gateCores: 4 })), []);
  const over = flagLines(advise({ 'vitest.config.ts': VITEST_READS }, { testCommand: 'vitest run --maxWorkers 8', gateCores: 4 }));
  assert.equal(over.length, 1);
  assert.match(over[0], /core share of 4/);
  // A percentage or the env itself is not a literal count.
  assert.deepEqual(flagLines(advise({ 'vitest.config.ts': VITEST_READS }, { testCommand: 'vitest run --maxWorkers=50%' })), []);
  assert.deepEqual(flagLines(advise({}, { testCommand: 'jest --maxWorkers=$KEEL_TEST_WORKERS' })), []);
});

test('REQ-SLOT-5 doctor names the worker flag of jest, pytest, node --test and playwright, also behind an npm script', () => {
  const cases = [
    ['jest -w 8', '-w 8'],
    ['jest --maxWorkers=6', '--maxWorkers 6'],
    ['python -m pytest -n 8 -q', '-n 8'],
    ['pytest --numprocesses=12', '--numprocesses 12'],
    ['node --test --test-concurrency=10 test/', '--test-concurrency 10'],
    ['npx playwright test --workers=6', '--workers 6'],
  ];
  for (const [command, named] of cases) {
    const flag = flagLines(
      advise({ 'jest.config.js': 'module.exports = { maxWorkers: process.env.KEEL_TEST_WORKERS };\n' }, { testCommand: command }),
    );
    assert.equal(flag.length, 1, command);
    assert.ok(flag[0].includes(named), `${command}: ${flag[0]}`);
  }
  const scripted = advise({ 'package.json': JSON.stringify({ scripts: { test: 'pytest -n 16' } }) }, { testCommand: 'npm test' });
  assert.equal(flagLines(scripted).length, 1, JSON.stringify(scripted));
  // `-n auto` is capped by PYTEST_XDIST_AUTO_NUM_WORKERS, so it is fine.
  assert.deepEqual(flagLines(advise({}, { testCommand: 'pytest -n auto' })), []);
});

test('REQ-SLOT-5 the test-files and held-out commands are checked for a worker flag too', () => {
  const lines = advise(
    { 'vitest.config.ts': VITEST_READS },
    { testCommand: 'vitest run', testFilesCommand: 'vitest run --maxWorkers=9 {files}', heldOutCommand: 'vitest run --maxWorkers=7' },
  );
  const flag = flagLines(lines);
  assert.equal(flag.length, 2, JSON.stringify(lines));
  assert.ok(flag.some((l) => l.includes('--maxWorkers 9')));
  assert.ok(flag.some((l) => l.includes('--maxWorkers 7')));
});

test('REQ-SLOT-5 a vitest config that does not read KEEL_TEST_WORKERS makes doctor warn with the one-line change', () => {
  const lines = configLines(advise({ 'vitest.config.ts': VITEST_IGNORES }, { testCommand: 'vitest run' }));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^vitest\.config\.ts does not read KEEL_TEST_WORKERS/);
  assert.ok(lines[0].includes('maxWorkers: Number(process.env.KEEL_TEST_WORKERS) || undefined'), lines[0]);
  const commandOnly = configLines(
    advise({ 'vitest.config.ts': VITEST_IGNORES }, { testCommand: 'vitest run --maxWorkers=$KEEL_TEST_WORKERS' }),
  );
  assert.equal(commandOnly.length, 1, 'mentioning the env in the command does not opt the config into the cap');
  // No config file at all: the doctor names the file to create.
  const none = configLines(advise({}, { testCommand: 'npm test' }).concat(advise({}, { testCommand: 'npx vitest run' })));
  assert.equal(none.length, 1, JSON.stringify(none));
  assert.match(none[0], /^vitest\.config\.ts does not read KEEL_TEST_WORKERS/);
});

test('REQ-SLOT-5 a vitest config that reads KEEL_TEST_WORKERS gives no warning, also in vite.config or one named by --config', () => {
  assert.deepEqual(configLines(advise({ 'vitest.config.ts': VITEST_READS }, { testCommand: 'vitest run' })), []);
  assert.deepEqual(configLines(advise({ 'vite.config.mts': VITEST_READS }, { testCommand: 'vitest run' })), []);
  assert.deepEqual(configLines(advise({ 'config/unit.ts': VITEST_READS }, { testCommand: 'vitest run --config config/unit.ts' })), []);
  assert.deepEqual(
    configLines(advise({ 'config/vitest unit.ts': VITEST_READS }, { testCommand: 'vitest run --config "config/vitest unit.ts"' })),
    [],
  );
  const named = configLines(
    advise({ 'config/unit.ts': VITEST_IGNORES, 'vitest.config.ts': VITEST_READS }, { testCommand: 'vitest -c config/unit.ts' }),
  );
  assert.equal(named.length, 1, 'the config the command names is the one read');
  assert.match(named[0], /^config\/unit\.ts does not read/);
  const mixed = configLines(
    advise(
      { 'config/unit.ts': VITEST_READS, 'config/held.ts': VITEST_IGNORES },
      { testCommand: 'vitest -c config/unit.ts', heldOutCommand: 'vitest --config=config/held.ts' },
    ),
  );
  assert.equal(mixed.length, 1, 'every distinct config used by a capped command is checked');
  assert.match(mixed[0], /^config\/held\.ts does not read/);
});

test('REQ-SLOT-5 a jest config that does not read KEEL_TEST_WORKERS makes doctor warn; one that reads it does not', () => {
  const ignores = configLines(advise({ 'jest.config.js': 'module.exports = { testEnvironment: "node" };\n' }, { testCommand: 'jest' }));
  assert.equal(ignores.length, 1);
  assert.match(ignores[0], /^jest\.config\.js does not read KEEL_TEST_WORKERS/);
  assert.ok(ignores[0].includes('maxWorkers: Number(process.env.KEEL_TEST_WORKERS) || undefined'), ignores[0]);
  const reads = 'module.exports = { maxWorkers: Number(process.env.KEEL_TEST_WORKERS) || undefined };\n';
  assert.deepEqual(configLines(advise({ 'jest.config.js': reads }, { testCommand: 'jest' })), []);
  // Config in package.json is JSON and cannot read the env: the doctor says where to move it.
  const pkg = configLines(advise({ 'package.json': JSON.stringify({ jest: { testEnvironment: 'node' } }) }, { testCommand: 'jest --ci' }));
  assert.equal(pkg.length, 1);
  assert.match(pkg[0], /move the "jest" key of package\.json to jest\.config\.js/);
});

test('REQ-SLOT-5 a repo whose test runner is not vitest or jest gets no config warning', () => {
  assert.deepEqual(advise({}, { testCommand: 'node --test test/' }), []);
  assert.deepEqual(advise({}, { testCommand: 'python -m pytest -n auto' }), []);
});
