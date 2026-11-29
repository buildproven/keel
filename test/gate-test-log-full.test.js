import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { BUGGY, FIXED_SRC, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
});

const card = parseCard('# T-1: test card\nkind: chore\nsize: S\n');
const LINES = 5000;

function failedTestStage(suite) {
  // The suite is on base, so the candidate does not change a runner file (REQ-GATE-4).
  const { dir, base } = fixtureRepo({ 'suite.mjs': `${suite}\n` });
  commit(dir, { 'notes.md': 'a change\n' });
  const config = fixtureConfig({ checks: { test: 'node suite.mjs' }, testCommand: 'node suite.mjs' });
  const receipt = gate({ repo: dir, base, card, config, receiptDir: join(process.env.KEEL_STATE_DIR, 'receipts') });
  const stage = receipt.results.find((r) => r.name === 'test');
  assert.equal(stage?.pass, false, JSON.stringify(receipt.results));
  assert.ok(stage.log, stage.output);
  return { stage, lines: readFileSync(stage.log, 'utf8').trimEnd().split('\n') };
}

// BUI-2260: on Linux CI the log kept 172 of 402 lines. Lines the reader has not yet taken wait in the writer's own
// memory, and are lost when the writer ends first; a runner that exits as soon as it has printed (`--test-force-exit`,
// `process.exit`) does that on every platform. 5,000 wide lines in one burst outrun any reader.
test('REQ-GATE-74 the saved log holds every line of a fast, large output', () => {
  const suite = [
    "const pad = 'x'.repeat(1000);",
    `for (let i = 1; i <= ${LINES}; i += 1) console.log(\`line \${i} \${pad}\`);`,
    "console.error('stderr after the burst');",
    'process.exit(1);',
  ].join('\n');
  const { stage, lines } = failedTestStage(suite);
  assert.equal(lines.length, LINES + 1);
  assert.match(lines[0], /^line 1 x{1000}$/);
  assert.match(lines[LINES - 1], new RegExp(`^line ${LINES} x{1000}$`));
  // stderr follows stdout, as before (REQ-GATE-73's tail reads the same output).
  assert.equal(lines.at(-1), 'stderr after the burst');
  assert.match(stage.output, /stderr after the burst/);
});

test('REQ-GATE-74 an output over 64 MiB is cut at 64 MiB with a note, and the test step still fails for its tests', () => {
  const suite = ["const line = `${'y'.repeat(1023)}\\n`;", 'process.stdout.write(line.repeat(65 * 1024));', 'process.exitCode = 1;'].join(
    '\n',
  );
  const { stage } = failedTestStage(suite);
  assert.equal(stage.problems.length, 0, JSON.stringify(stage.problems));
  assert.match(stage.output, /keel: output cut at 67108864 of 68157440 bytes/);
});

// The output files take only what the gate reads back, so a runaway printer cannot fill the disk until its timeout:
// past 64 MiB the command is stopped, as the 64 MiB pipe buffer stopped it before (REQ-GATE-67).
test('REQ-GATE-74 a test command that prints without end is stopped soon after its output passes 64 MiB', () => {
  const start = Date.now();
  const { stage } = failedTestStage("const line = `${'z'.repeat(1023)}\\n`;\nfor (;;) process.stdout.write(line);");
  assert.ok(Date.now() - start < 20_000, `took ${Date.now() - start} ms`);
  assert.match(stage.output, /keel: output cut at 67108864 of \d+ bytes/);
  const size = Number(/of (\d+) bytes/.exec(stage.output)[1]);
  assert.ok(size < 4 * 67108864, `wrote ${size} bytes`);
});

// A process the command leaves behind writes to the same file, and no closed pipe stops it now: the gate stops it.
test('REQ-GATE-74 a process the test command leaves printing is stopped when the command ends', async (t) => {
  // Each run of the command (the gate retries a failed one, REQ-GATE-18) leaves one printer and records its pid.
  const pids = tmp('keel-orphan-');
  const orphan = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); for (;;) console.log('left behind');";
  const suite = [
    "import { spawn } from 'node:child_process';",
    "import { existsSync } from 'node:fs';",
    `const file = ${JSON.stringify(pids)} + '/' + process.pid;`,
    `spawn(process.execPath, ['-e', ${JSON.stringify(orphan)}, file], { stdio: 'inherit' }).unref();`,
    'while (!existsSync(file)) await new Promise((r) => setTimeout(r, 10));',
    'process.exit(1);',
  ].join('\n');
  failedTestStage(suite);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      if (err.code === 'ESRCH') return false;
      throw err;
    }
  };
  const left = readdirSync(pids).map((f) => Number(readFileSync(join(pids, f), 'utf8')));
  t.after(() => left.filter(alive).forEach((pid) => process.kill(pid, 'SIGKILL')));
  assert.ok(left.length >= 1, 'the command left no printer');
  for (let i = 0; i < 50 && left.some(alive); i += 1) await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(left.filter(alive), []);
});

test('REQ-GATE-74 a shell error from the test command is still in the saved log', () => {
  const { lines } = failedTestStage("console.log('before'); process.exit(1);");
  assert.deepEqual(lines, ['before']);
  const { dir, base } = fixtureRepo({ 'suite.mjs': "console.log('unused');\n" });
  commit(dir, { 'notes.md': 'a change\n' });
  const config = fixtureConfig({ checks: { test: 'no-such-keel-command-2260' }, testCommand: 'no-such-keel-command-2260' });
  const stage = gate({ repo: dir, base, card, config, receiptDir: join(process.env.KEEL_STATE_DIR, 'receipts') }).results.find(
    (r) => r.name === 'test',
  );
  assert.equal(stage.pass, false);
  assert.match(readFileSync(stage.log, 'utf8'), /no-such-keel-command-2260/);
});

// The mutation command runs through the same capture as every other gate command (REQ-GATE-20).
test('REQ-GATE-74 the mutation stage keeps the last line of a fast, large output and still gets KEEL_CHANGED_FILES', () => {
  const mutate = [
    "const pad = 'x'.repeat(1000);",
    `for (let i = 1; i <= ${LINES}; i += 1) console.log(\`line \${i} \${pad}\`);`,
    "console.log('survived: ' + process.env.KEEL_CHANGED_FILES);",
    'process.exit(1);',
  ].join('\n');
  const { dir, base } = fixtureRepo({ ...BUGGY, 'mutate.mjs': `${mutate}\n` });
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC });
  const config = fixtureConfig({ mutation: 'node mutate.mjs' });
  const receipt = gate({ repo: dir, base, card: parseCard('# T-2: bug card\nkind: bug\nsize: S\n'), config });
  const stage = receipt.results.find((r) => r.name === 'mutation');
  assert.equal(stage?.pass, false, JSON.stringify(receipt.results));
  assert.match(stage.output, /survived: src\/add\.js\n$/);
  assert.match(stage.output, new RegExp(`line ${LINES} x{1000}\\nsurvived`));
});

// A leftover that ignores SIGTERM gets SIGKILL after a short grace, so it cannot write on to the file either.
test('REQ-GATE-74 a process the test command leaves printing that ignores SIGTERM is still stopped', async (t) => {
  const pids = tmp('keel-orphan-');
  const orphan =
    "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); for (;;) console.log('left behind');";
  const suite = [
    "import { spawn } from 'node:child_process';",
    "import { existsSync } from 'node:fs';",
    `const file = ${JSON.stringify(pids)} + '/' + process.pid;`,
    `spawn(process.execPath, ['-e', ${JSON.stringify(orphan)}, file], { stdio: 'inherit' }).unref();`,
    'while (!existsSync(file)) await new Promise((r) => setTimeout(r, 10));',
    'process.exit(1);',
  ].join('\n');
  failedTestStage(suite);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      if (err.code === 'ESRCH') return false;
      throw err;
    }
  };
  const left = readdirSync(pids).map((f) => Number(readFileSync(join(pids, f), 'utf8')));
  t.after(() => left.filter(alive).forEach((pid) => process.kill(pid, 'SIGKILL')));
  assert.ok(left.length >= 1, 'the command left no printer');
  for (let i = 0; i < 100 && left.some(alive); i += 1) await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(left.filter(alive), []);
});
