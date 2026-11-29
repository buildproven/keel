import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate } from '../src/gate.js';
import { LOCKED, acquireRunLock, runLockHeld } from '../src/run-lock.js';
import { BUGGY, FIXED_SRC, FIXTURE_TEST, REGRESSION_TEST, commit, fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const card = () => parseCard('# T-1: test card\nkind: bug\nsize: S\n');
const KEEL_JSON = { 'keel.json': `${JSON.stringify({ checks: { t: 'true' }, testCommand: 'true' })}\n` };
const AUTOCLEAN = new URL('../src/autoclean.js', import.meta.url).href;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-gate-lock-state-');
});

/** A parked Keel worktree of card T-1 under the state dir, holding a passing fix as Keel's leftovers commit (REQ-RUN-7). */
function parked() {
  const { dir: repo, base } = fixtureRepo({ ...BUGGY, ...KEEL_JSON });
  const name = `${basename(repo)}-abc12345-T-1`;
  const wt = join(process.env.KEEL_STATE_DIR, 'worktrees', name);
  g(repo, 'worktree', 'add', '-q', '-b', 'keel/T-1', wt);
  commit(wt, { ...REGRESSION_TEST, ...FIXED_SRC }, 'chore(T-1): keel attempt 1 leftovers');
  return { repo, base, wt, lock: join(process.env.KEEL_STATE_DIR, 'locks', name) };
}

/** A check command that runs `body` (a node module) while the gate is in its candidate stage. */
function check(body) {
  const script = join(tmp('keel-gate-lock-script-'), 'check.mjs');
  writeFileSync(script, body);
  return `node ${JSON.stringify(script)}`;
}

test('REQ-CLEAN-7 keel gate in a parked worktree holds its run lock until it exits', () => {
  const { base, wt, lock } = parked();
  const out = join(tmp('keel-gate-lock-out-'), 'held.json');
  const runLock = new URL('../src/run-lock.js', import.meta.url).href;
  const probe = check(
    `import { writeFileSync } from 'node:fs';\nconst { runLockHeld } = await import(${JSON.stringify(runLock)});\n` +
      `writeFileSync(${JSON.stringify(out)}, JSON.stringify(runLockHeld(${JSON.stringify(lock)})));\n`,
  );
  const r = gate({ repo: wt, base, card: card(), config: fixtureConfig({ checks: { probe, test: FIXTURE_TEST } }) });
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(JSON.parse(readFileSync(out, 'utf8')), true, 'another process sees the lock held while the gate runs');
  assert.equal(runLockHeld(lock), false, 'the gate releases the lock when it ends');
  assert.deepEqual(
    readdirSync(join(process.env.KEEL_STATE_DIR, 'locks')).filter((f) => f.startsWith(basename(lock))),
    [],
    'no lock entry is left behind',
  );
});

test('REQ-CLEAN-7 a subdirectory of a parked worktree is held too, and a run that starts meanwhile yields', () => {
  const { base, wt, lock } = parked();
  const out = join(tmp('keel-gate-lock-out-'), 'run.json');
  const runLock = new URL('../src/run-lock.js', import.meta.url).href;
  const probe = check(
    `import { writeFileSync } from 'node:fs';\nconst { acquireRunLock } = await import(${JSON.stringify(runLock)});\n` +
      `let code = 'taken';\ntry { acquireRunLock(${JSON.stringify(lock)})(); } catch (e) { code = e.code; }\n` +
      `writeFileSync(${JSON.stringify(out)}, JSON.stringify(code));\nprocess.exitCode = 1;\n`,
  );
  // The probe fails its check, so the gate stops at the candidate stage: only the lock is under test here.
  const r = gate({ repo: join(wt, 'src'), base, card: card(), config: fixtureConfig({ checks: { probe, test: FIXTURE_TEST } }) });
  assert.equal(r.pass, false);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')), LOCKED);
  assert.equal(runLockHeld(lock), false, 'the gate releases the lock when it ends');
});

test('REQ-CLEAN-7 a gate inside a keel run that holds the lock leaves the run its lock', () => {
  const { base, wt, lock } = parked();
  const release = acquireRunLock(lock);
  try {
    const r = gate({ repo: wt, base, card: card(), config: fixtureConfig() });
    assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
    assert.equal(runLockHeld(lock), true, "the run's own entry stays");
  } finally {
    release();
  }
  assert.equal(runLockHeld(lock), false);
});

test('REQ-CLEAN-7 a gate outside the state dir takes no lock', () => {
  const { dir, base } = fixtureRepo();
  commit(dir, { ...REGRESSION_TEST, ...FIXED_SRC });
  const r = gate({ repo: dir, base, card: card(), config: fixtureConfig() });
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  assert.equal(existsSync(join(process.env.KEEL_STATE_DIR, 'locks')), false);
});

test('REQ-CLEAN-8 the cleanup keeps a worktree a live keel gate holds and logs it in use', () => {
  const { base, wt } = parked();
  const out = join(tmp('keel-gate-lock-out-'), 'lines.json');
  const cleanup = check(
    `import { writeFileSync } from 'node:fs';\nconst { autoClean } = await import(${JSON.stringify(AUTOCLEAN)});\n` +
      `const lines = [];\nautoClean({ log: (l) => lines.push(l), now: Date.now() + 30 * 86400000, tmpRoot: ${JSON.stringify(tmp('keel-gate-lock-tmp-'))} });\n` +
      `writeFileSync(${JSON.stringify(out)}, JSON.stringify(lines));\n`,
  );
  const r = gate({ repo: wt, base, card: card(), config: fixtureConfig({ checks: { cleanup, test: FIXTURE_TEST } }) });
  assert.equal(r.pass, true, JSON.stringify(r.results, null, 2));
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [`kept ${wt}: in use`]);
  assert.ok(existsSync(wt));
});

test('REQ-GATE-76 a repo dir removed during the gate fails with that cause, not a raw spawn ENOENT', () => {
  const { base, wt } = parked();
  const remove = check(`import { rmSync } from 'node:fs';\nrmSync(${JSON.stringify(wt)}, { recursive: true, force: true });\n`);
  assert.throws(
    () => gate({ repo: wt, base, card: card(), config: fixtureConfig({ checks: { remove, test: FIXTURE_TEST } }) }),
    (e) => {
      assert.equal(e.message, `repo dir ${wt} was removed during the gate`);
      assert.match(String(e.cause?.message), /ENOENT/);
      return true;
    },
  );
});

test('REQ-GATE-76 a repo dir missing from the start is not reported as removed during the gate', () => {
  const missing = join(tmp('keel-gate-lock-gone-'), 'nope');
  assert.throws(
    () => gate({ repo: missing, base: 'HEAD', card: card(), config: fixtureConfig() }),
    (e) => !/removed during the gate/.test(e.message),
  );
});
