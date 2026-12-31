import { spawn, spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { nodeBin } from './node-bin.js';

/**
 * Timeouts that count only the time the machine is awake (REQ-GATE-67). Node's `spawnSync` timeout runs on a clock that,
 * on macOS, goes on while the machine sleeps, so a stage that started before a lid-closed Maintenance Sleep was killed
 * after 15 minutes of wall time with seconds of work done (BUI-1708). The command runs under this file as a watchdog
 * process: it ticks, and a gap between ticks much longer than a tick is time the machine (or the watchdog) was
 * suspended, so it counts as one tick only. The result has `spawnSync`'s shape, with its ETIMEDOUT error on a timeout.
 */
const WATCHDOG = fileURLToPath(import.meta.url);
const FORWARD = ['SIGTERM', 'SIGINT', 'SIGHUP'];
/** How long a stopped command's process group has after SIGTERM before SIGKILL (REQ-GATE-82). */
const KILL_AFTER_MS = 5000;
/**
 * The grace of a watchdog under another one (REQ-GATE-113), which each watchdog sets for its command. It is a fifth of its
 * own, and the gate's launcher (REQ-GATE-110) between the two waits two fifths, so each inner SIGKILL comes before the
 * outer one, which would otherwise end the inner watchdog first and leave its command, in a group of its own, running for good.
 */
const GRACE_ENV = 'KEEL_NESTED_STOP_GRACE_MS';
const graceMs = () => {
  const given = Number(process.env[GRACE_ENV]);
  return given > 0 && given < KILL_AFTER_MS ? given : KILL_AFTER_MS;
};

/** The tick of a timeout: a twentieth of it, 20 ms to 1 s. A gap over ten ticks is suspended time. */
export const tickFor = (timeoutMs) => Math.min(1000, Math.max(20, Math.floor(timeoutMs / 20)));

/** The awake time one tick interval adds: all of it, or one tick when the gap shows the machine was suspended. */
export const awakeMs = (gapMs, tickMs) => (gapMs > 10 * tickMs ? tickMs : gapMs);

/** The time every watchdog of this process counted as suspended (REQ-GATE-69), so far. */
let suspendedTotal = 0;

/**
 * A clock in ms that leaves out the time a watchdog saw the machine suspended (REQ-GATE-69): `performance.now()`, which on
 * macOS goes on while the machine sleeps, less every suspended gap the watchdogs of this process counted. The gate times
 * its stages with it, so a stage that ran across a sleep shows the time it worked, not the time the lid was shut.
 */
export const awakeNow = () => performance.now() - suspendedTotal;

/** The ms every watchdog of this process counted as suspended so far (REQ-GATE-69); the gate reads it around a run (REQ-GATE-122). */
export const suspendedNow = () => suspendedTotal;

/** `spawnSync(cmd, args, options)` with `timeoutMs` of awake time instead of `options.timeout`. */
export function spawnAwake(cmd, args, options, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`awake timeout must be a positive number, not ${timeoutMs}`);
  // A non-string command is a harness fault, as `spawnSync` treats it; argv would quietly make it a string.
  if (![cmd, ...args].every((a) => typeof a === 'string')) throw new TypeError(`command and arguments must be strings: ${cmd}`);
  const opts = { ...options, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] };
  delete opts.timeout; // the watchdog keeps the time
  const r = spawnSync(nodeBin(), [WATCHDOG, String(timeoutMs), cmd, ...args], opts);
  const note = parseNote(r.output?.[3]);
  suspendedTotal += note.suspendedMs ?? 0;
  const { output, ...result } = r;
  const out = { ...result, output: output ? output.slice(0, 3) : output };
  const fault = (code) => Object.assign(new Error(`spawnSync ${cmd} ${code}`), { code });
  if (note.error) return { ...out, status: null, signal: null, error: fault(note.error) };
  // The child's own exit and signal, from the note; without one (the watchdog crashed), the watchdog's own.
  const exit = note.exit ? { status: note.exit.code, signal: note.exit.signal } : {};
  return { ...out, ...exit, ...(note.timedOut ? { error: fault('ETIMEDOUT') } : {}) };
}

/**
 * The watchdog's lines on fd 3, merged: `{ timedOut, suspendedMs }`, `{ error }` (a code), `{ exit: { code, signal },
 * suspendedMs }`. A later `suspendedMs` holds all of an earlier one.
 */
function parseNote(raw) {
  const lines = raw ? String(raw).split('\n').filter(Boolean) : [];
  return Object.assign({}, ...lines.map((l) => JSON.parse(l)));
}

/**
 * The watchdog process: run the command, kill it with SIGTERM after `timeoutMs` awake. The command's stdin, stdout, and
 * stderr go through this process, never straight to the caller, so that on a timeout (or a signal from the caller, such
 * as `spawnSync`'s ENOBUFS kill) the watchdog can drop them and exit as `spawnSync`'s own timeout does: a process the
 * command left behind may hold the command's pipes, but never the caller's, so the caller is not kept waiting.
 * The command runs in a process group of its own, and every signal goes to the whole group, so nothing it started is
 * left running (REQ-GATE-82, REQ-GATE-83): on a timeout or a forwarded signal, the group gets that signal, then SIGKILL
 * `graceMs()` later if any member remains, and the watchdog exits once the group is empty or killed. When the
 * command exits by itself, what is still in its group gets SIGKILL at once. A process that left the group (`setsid`)
 * is out of reach; it holds only the command's pipes, which the timeout drops as before. On macOS a process forked while
 * the group is signalled can miss the signal (killpg does not wait for a fork in progress); the SIGKILL ends it.
 */
function watch(timeoutMs, cmd, args) {
  const tickMs = tickFor(timeoutMs);
  // The clock starts before the command does: a command that stops this watchdog at once (as a sleep can, or the
  // REQ-GATE-69 test does) must still have that gap counted, which it is not if `last` is read after the stop.
  let awake = 0;
  let suspended = 0; // the gaps not counted as awake (REQ-GATE-69)
  let last = performance.now();
  const grace = graceMs();
  const env = { ...process.env, [GRACE_ENV]: String(Math.max(1, Math.floor(grace / 5))) };
  const child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  /** Signal the command's process group; false when the group is gone (a member we may not signal still counts). */
  const group = (signal) => {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (e) {
      if (e.code === 'ESRCH') return false;
      if (e.code === 'EPERM') return true;
      throw e;
    }
  };
  // At most three short lines in all, far under the 4096 bytes a pipe always holds, so this write never waits.
  const note = (value) => writeSync(3, `${JSON.stringify(value)}\n`);
  let stopped = false;
  const stop = () => {
    stopped = true;
    process.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  // Output goes through stream writes, which wait for a full pipe; `pending` counts the writes not yet done, and the
  // child's stream pauses while the caller's pipe is full. A closed reader (the caller hit maxBuffer and killed this
  // process) ends the copying; any other write error is a harness fault and crashes the watchdog visibly.
  let pending = 0;
  let closed = null;
  const copy = (from, to) => {
    to.on('error', (e) => {
      if (e.code !== 'EPIPE') throw e;
      stop();
    });
    from.on('data', (chunk) => {
      if (stopped) return;
      pending += 1;
      const room = to.write(chunk, () => {
        pending -= 1;
        finish();
      });
      if (!room) {
        from.pause();
        to.once('drain', () => from.resume());
      }
    });
  };
  copy(child.stdout, process.stdout);
  copy(child.stderr, process.stderr);
  // A command that exits before it reads all its input breaks its stdin pipe; its exit says what happened (REQ-RUN-29).
  child.stdin.on('error', (e) => {
    if (e.code !== 'EPIPE') throw e;
  });
  process.stdin.pipe(child.stdin);
  // A timeout or a forwarded signal: the whole group gets it, and SIGKILL later if any member remains (REQ-GATE-82).
  let killer = null;
  let killed = false;
  const end = (signal) => {
    group(signal);
    stop();
    killer ??= setTimeout(() => {
      killed = true;
      group('SIGKILL');
    }, grace);
  };
  const forward = Object.fromEntries(FORWARD.map((s) => [s, () => end(s)]));
  for (const s of FORWARD) process.on(s, forward[s]);
  let fired = false;
  /** Count the time since the last count: awake, or one tick of it and the rest suspended. */
  const count = () => {
    const now = performance.now();
    const add = awakeMs(now - last, tickMs);
    awake += add;
    suspended += now - last - add;
    last = now;
  };
  const timer = setInterval(() => {
    count();
    if (awake >= timeoutMs && !fired) {
      fired = true;
      note({ timedOut: true, suspendedMs: suspended });
      end('SIGTERM');
    }
  }, tickMs);
  child.on('error', (e) => {
    if (child.pid !== undefined) throw e; // a failure after start (a kill that failed) is a harness fault, shown as a crash
    clearInterval(timer);
    note({ error: e.code });
    process.exit(127);
  });
  // A command that exits by itself leaves nothing in its group (REQ-GATE-83): a leftover would keep running, and one
  // that holds the command's output would keep `close` back until the timeout.
  child.on('exit', () => {
    if (!killer) group('SIGKILL');
  });
  // `close` comes once the command has exited and its output pipes are closed, or dropped by stop(). The watchdog exits
  // when every write of the output it read is done, so none is lost, and, after a timeout or a forwarded signal, once
  // the group is empty or has had its SIGKILL (REQ-GATE-82).
  let exiting = false;
  const finish = () => {
    if (!closed || pending > 0 || exiting) return;
    exiting = true;
    const { code, signal } = closed;
    const done = () => {
      clearTimeout(killer);
      note({ exit: { code, signal }, suspendedMs: suspended });
      process.exit(signal ? 128 + constants.signals[signal] : code); // as a shell reports it; the caller reads the note
    };
    // Only a stopped group is waited for, and at most until its SIGKILL; after a normal exit it has had SIGKILL already.
    const wait = () => (killer && !killed && group(0) ? setTimeout(wait, 20) : done());
    wait();
  };
  child.on('close', (code, signal) => {
    clearInterval(timer);
    count(); // a command that ends at wake-up, before the next tick, still has its last gap counted
    closed = { code, signal };
    finish();
  });
}

if (process.argv[1] === WATCHDOG) watch(Number(process.argv[2]), process.argv[3], process.argv.slice(4));
