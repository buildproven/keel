// keel ship: merge ready branches through a per-repo merge train around `keel gate --status` (DESIGN REQ-SHIP-1..25, 30, 31, 42, 44, 46).
//   keel ship <repo-dir> [<branch>...]                               one train: every queued branch and every local branch
//                                                                     with an open PR (or only the named branches), ONE gate, ONE PR
//   keel ship --red-main <repo-dir> [<branch>...]                    the same while the main nightly is red (REQ-SHIP-44)
//   keel ship add <repo-dir> <branch> <card.md> <pr-title> <body.md>  queue a branch with its keel card and PR text
//   keel ship status [<repo-dir>]                                     queues, the running train, the last results
//   SHIP_STATE_DIR (default ~/.local/state/keel/ship), SHIP_TMPDIR, SHIP_POLL_MS, SHIP_STOP_GRACE_MS override the defaults (tests)
// Never force-pushes, never merges as an admin, never bypasses hooks. Re-running is safe: merged branches leave the queue.
// Moved from machine-setup's `scripts/ship.mjs` with its behavior unchanged (REQ-SHIP-24).
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { recurClass } from './config.js';
import { checkEnv } from './env.js';
import { stateDir as keelStateDir } from './ledger.js';
import { redMain } from './nightly.js';
import { builtCardFile } from './run.js';
import { OPEN_HOLD_MS, fixedSlots, withGateSlot } from './slots.js';

const STATE = process.env.SHIP_STATE_DIR ?? join(homedir(), '.local', 'state', 'keel', 'ship');
const POLL_MS = Number(process.env.SHIP_POLL_MS ?? 15000);
// Polls to wait while GitHub calls the PR BLOCKED after every reported check finished and passed: a required check that has not
// registered yet (REQ-SHIP-5). 40 × 15 s = 10 min [no standard]; SHIP_BLOCKED_POLLS overrides it (tests).
const BLOCKED_POLLS = Number(process.env.SHIP_BLOCKED_POLLS ?? 40);
// gh pr view --json mergeStateStatus values: mergeable now (UNSTABLE = only a non-required check failed), and
// "not mergeable yet" (a required check is pending or not registered).
const MERGEABLE_STATES = new Set(['CLEAN', 'UNSTABLE', 'HAS_HOOKS']);
// Tries for `gh pr create` on a gated train: GitHub's API fails now and then (GraphQL "Something went wrong",
// 2026-11-25 lost a gated 4-branch train), and a lost PR costs a whole re-gate. 6 tries, the wait
// doubling from SHIP_POLL_MS (15 s up to 4 min, about 8 min in all) [no standard]; SHIP_CREATE_TRIES overrides it (tests).
const CREATE_TRIES = Number(process.env.SHIP_CREATE_TRIES ?? 6);
const WAITING_STATES = new Set(['BLOCKED', 'UNKNOWN']);
const STALE_MS = 60_000;
const KINDS = ['feature', 'bug', 'infra', 'ui', 'refactor', 'chore']; // most demanding first: the train takes the first any member has
const SIZES = ['S', 'M', 'L'];
const FIELDS = ['kind', 'size', 'paths', 'heldOut', 'allowEdits', 'approvedEdits', 'acceptance', 'testScope'];

class ShipError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}
const log = (line) => process.stdout.write(`ship: ${line}\n`);
const sleep = (ms) => ms > 0 && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const NET_TRIES = Number(process.env.SHIP_NET_TRIES ?? 4);
const NET_WAIT_MS = Number(process.env.SHIP_NET_WAIT_MS ?? 15000);
/**
 * REQ-SHIP-16: what git and gh print when the connection to GitHub drops, not when GitHub refuses. Round 3 of
 * 2026-11-29 lost the games, podium-finder and keel trains to `Connection reset by peer` and `HTTP2 framing layer`.
 */
const NET_ERROR =
  /Connection reset by peer|HTTP2 framing layer|Could not resolve host|Failed to connect to|Connection timed out|Operation timed out|TLS handshake timeout|i\/o timeout|unexpected disconnect|early EOF|unexpected EOF|The requested URL returned error: 50[234]|HTTP 50[234]|error connecting to api\.github\.com/i;

// `gh pr create` is not tried again: GitHub can open the PR and still fail the call (REQ-SHIP-11 handles it).
const retries = (cmd, args) => (cmd === 'git' || cmd === 'gh') && !(cmd === 'gh' && args[0] === 'pr' && args[1] === 'create');

function run(cmd, args, { cwd, allowFail = false, input, env } = {}) {
  let r;
  const retry = retries(cmd, args);
  for (let attempt = 1; ; attempt++) {
    r = spawnSync(cmd, args, { cwd, encoding: 'utf8', input, env, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || r.status === 0 || !retry || attempt >= NET_TRIES || !NET_ERROR.test(`${r.stderr}${r.stdout}`)) break;
    const wait = NET_WAIT_MS * attempt;
    log(`network error on ${cmd} ${args[0]} (try ${attempt} of ${NET_TRIES}), trying again in ${Math.round(wait / 1000)} s`);
    sleep(wait);
  }
  if (r.error) throw new ShipError(`${cmd} could not run: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    const tail = `${r.stderr}${r.stdout}`.trim().split('\n').slice(-8).join('\n');
    throw new ShipError(`${cmd} ${args.join(' ')} failed (exit ${r.status})${tail ? `:\n${tail}` : ''}`);
  }
  return r;
}
const git = (cwd, ...args) => run('git', args, { cwd }).stdout.trim();
const gitOk = (cwd, ...args) => run('git', args, { cwd, allowFail: true }).status === 0;

// ---- stop on a signal (REQ-SHIP-42) ----------------------------------------------------------------------------------
// Node runs no signal listener inside `spawnSync` (REQ-GATE-110), so the long commands (each gate, `gh pr checks --watch`)
// and the waits run async: a signal reaches the listener while they run, and at the next `checkpoint` after a sync step.

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
// After the signal, a command has this long to end before it gets SIGKILL: `keel gate` ends at once (REQ-GATE-110), and
// 10 s keeps ship well inside the 30 s it has to end [no standard]; SHIP_STOP_GRACE_MS overrides it (tests).
const STOP_GRACE_MS = Number(process.env.SHIP_STOP_GRACE_MS ?? 10000);
// The signal this ship got (null: none), the async commands running, and the waits to end early.
const halt = { signal: null, children: new Set(), wakes: new Set() };

class Stopped extends ShipError {
  constructor(signal) {
    super(`stopped by ${signal}; no further gate started and every member stays queued`, 130);
  }
}

/** The signal listener: give each running command the signal (SIGKILL after STOP_GRACE_MS) and end every wait. */
function stopOn(signal) {
  log(`got ${signal}: stopping`);
  halt.signal ??= signal;
  for (const child of halt.children) {
    child.kill(signal);
    child.killTimer ??= setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
  }
  for (const wake of halt.wakes) wake();
}

/** Let a signal that came during a sync step run its listener, then stop if one did. */
async function checkpoint() {
  await new Promise((done) => setImmediate(done));
  if (halt.signal) throw new Stopped(halt.signal);
}

/** Wait `ms`; a signal ends the wait at once and stops ship. */
async function pause(ms) {
  if (ms > 0)
    await new Promise((done) => {
      const wake = () => {
        clearTimeout(timer);
        halt.wakes.delete(wake);
        done();
      };
      const timer = setTimeout(wake, ms);
      halt.wakes.add(wake);
    });
  await checkpoint();
}

/** One run of `cmd` that a signal can reach: `{ status, stdout, stderr }`, or `{ error }` when it cannot start. */
function spawnStoppable(cmd, args, cwd) {
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    halt.children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    const end = (result) => {
      halt.children.delete(child);
      clearTimeout(child.killTimer);
      done(result);
    };
    child.once('error', (error) => end({ status: null, stdout, stderr, error }));
    child.once('close', (status) => end({ status, stdout, stderr }));
  });
}

/**
 * `run(cmd, args, { cwd, allowFail: true })` for a long command, async so a signal stops it (REQ-SHIP-42): any exit status
 * is returned, a network error is tried again as in `run` (REQ-SHIP-16). `echo` prints the output when the command ends,
 * also when a signal ended it. A signal throws `Stopped` once the command has ended.
 */
async function runStoppable(cmd, args, { cwd, echo = false } = {}) {
  await checkpoint();
  let r;
  for (let attempt = 1; ; attempt++) {
    r = await spawnStoppable(cmd, args, cwd);
    if (halt.signal || r.error || r.status === 0 || !retries(cmd, args) || attempt >= NET_TRIES) break;
    if (!NET_ERROR.test(`${r.stderr}${r.stdout}`)) break;
    const wait = NET_WAIT_MS * attempt;
    log(`network error on ${cmd} ${args[0]} (try ${attempt} of ${NET_TRIES}), trying again in ${Math.round(wait / 1000)} s`);
    await pause(wait);
  }
  if (echo) {
    const out = `${r.stdout}${r.stderr}`;
    process.stdout.write(out.endsWith('\n') || !out ? out : `${out}\n`);
  }
  if (halt.signal) throw new Stopped(halt.signal);
  if (r.error) throw new ShipError(`${cmd} could not run: ${r.error.message}`);
  return r;
}

// ---- card ------------------------------------------------------------------------------------------------------------

const list = (v) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

// The card rules below copy keel's `parseCard` (keel src/config.js, REQ-LINEAR-12, REQ-CARD-2/5/6), so a card keel
// passes keeps all its scope in the train and a card keel refuses fails at `ship add`, not after a gate (REQ-SHIP-21).
const KEEL_BLOCK = /```keel[ \t]*\n([\s\S]*?)```[ \t]*\n?/;
const NAME = /^[A-Za-z0-9_-]+$/;
const NEW_MARK = /(?:^|\s+)\(new\)$/i;

/** A `paths`/`allowEdits` value: a comma list or a JSON array of strings; a stray bracket or quote is an error. */
function pathList(file, field, v) {
  let items;
  try {
    const parsed = JSON.parse(v);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) items = parsed.map((p) => p.trim()).filter(Boolean);
  } catch {
    // REQ-SHIP-21: not JSON, so keel reads it as a comma list.
  }
  items ??= list(v);
  for (const item of items)
    if (/[[\]"]/.test(item))
      throw new ShipError(
        `card ${file}: ${field} item ${JSON.stringify(item)} holds a bracket or quote; write a comma list or a JSON array of strings`,
      );
  return items;
}

/**
 * The fields keel reads: `key: value` header lines before the first `## `, and the lines of the first ```keel block
 * anywhere (a field in both, or twice, is an error). Paths keep keel's ` (new)` marker: keel reads the train card again.
 */
export function parseCard(text, file) {
  const fields = {};
  const add = (key, value, from) => {
    if (!FIELDS.includes(key)) throw new ShipError(`card ${file}: unknown header "${key}"${from}`);
    if (Object.hasOwn(fields, key)) throw new ShipError(`card ${file}: header "${key}" is given twice${from}`);
    fields[key] = value.trim();
  };
  const block = KEEL_BLOCK.exec(text);
  for (const line of (block ? text.replace(KEEL_BLOCK, '') : text).split(/^## /m)[0].split('\n')) {
    const m = /^([A-Za-z]+):\s*(.*)$/.exec(line.trim());
    if (m) add(m[1], m[2], '');
  }
  for (const line of (block?.[1] ?? '').split('\n').filter((l) => l.trim())) {
    const kv = /^([A-Za-z]+):\s*(.*)$/.exec(line);
    if (!kv) {
      const hint = /^\s*-\s/.test(line) ? ' (a YAML list is not read: write `paths: a, b` on one line)' : '';
      throw new ShipError(`card ${file}: malformed line in its keel block: "${line.trim()}"${hint}`);
    }
    add(kv[1], kv[2], ' (in the keel block or the header)');
  }
  if (!KINDS.includes(fields.kind)) throw new ShipError(`card ${file}: kind "${fields.kind}" is not one of ${KINDS.join(', ')}`);
  if (!SIZES.includes(fields.size)) throw new ShipError(`card ${file}: size "${fields.size}" is not one of ${SIZES.join(', ')}`);
  const acceptance = list(fields.acceptance);
  for (const a of acceptance) if (!NAME.test(a)) throw new ShipError(`card ${file}: acceptance name "${a}" must match [A-Za-z0-9_-]+`);
  const paths = pathList(file, 'paths', fields.paths);
  for (const p of paths)
    if (!p.replace(NEW_MARK, '')) throw new ShipError(`card ${file}: paths item ${JSON.stringify(p)} names no path; write "<path> (new)"`);
  const allowEdits = pathList(file, 'allowEdits', fields.allowEdits);
  const marked = allowEdits.find((p) => NEW_MARK.test(p));
  if (marked)
    throw new ShipError(
      `card ${file}: allowEdits lists existing files only; ${JSON.stringify(marked)} is marked new: put a new file in paths as "<path> (new)"`,
    );
  // REQ-SHIP-32: an approved path (REQ-RUN-30) stays proved in the train (REQ-GATE-44), so it must be one allowEdits opens.
  const approvedEdits = pathList(file, 'approvedEdits', fields.approvedEdits);
  const stray = approvedEdits.find((p) => !allowEdits.includes(p));
  if (stray)
    throw new ShipError(`card ${file}: approvedEdits item ${JSON.stringify(stray)} is not in allowEdits; list it in allowEdits too`);
  // REQ-CFG-3: as keel's parseCard, a card can only widen the test scope (REQ-GATE-103), so `full` is its one value.
  if (Object.hasOwn(fields, 'testScope') && fields.testScope !== 'full')
    throw new ShipError(`card ${file}: testScope "${fields.testScope}" is not allowed; the only card value is full`);
  const testScope = Object.hasOwn(fields, 'testScope') ? 'full' : null;
  return {
    kind: fields.kind,
    size: fields.size,
    paths,
    allowEdits,
    approvedEdits,
    acceptance,
    heldOut: fields.heldOut || null,
    testScope,
    text,
  };
}

/** A card for a branch that has none: kind from its conventional commit types (as keel REQ-CLI-7), size S, unscoped. */
function derivedCard(cwd, base, ref, branch) {
  const subjects = git(cwd, 'log', '--format=%s', `${base}..${ref}`).split('\n');
  const types = subjects.map((s) => /^(\w+)(\([^)]*\))?!?:/.exec(s)?.[1]).filter(Boolean);
  const kind = types.includes('feat')
    ? 'feature'
    : types.includes('fix')
      ? 'bug'
      : types.some((t) => t === 'ci' || t === 'build')
        ? 'infra'
        : types.some((t) => t === 'refactor' || t === 'perf')
          ? 'refactor'
          : 'chore';
  return {
    kind,
    size: 'S',
    paths: [],
    allowEdits: [],
    approvedEdits: [],
    acceptance: [],
    heldOut: null,
    testScope: null,
    text: `# ${branch}\n\nNo card; derived.\n`,
  };
}

// Every keel block goes, not only the first the parse read: a second one would become the first when ship reads the text.
const KEEL_BLOCKS = /```keel[ \t]*\n[\s\S]*?```[ \t]*\n?/g;
const FIELD_LINE = new RegExp(`^[^\\S\\n]*(?:${FIELDS.join('|')}):.*(?:\\n|$)`, 'gm');
/** A `paths`/`allowEdits` value ship reads back: a comma list, or a JSON array when an item holds a comma. */
const fieldList = (items) => (items.some((p) => p.includes(',')) ? JSON.stringify(items) : items.join(', '));

/**
 * The card text of a card `keel run` gated (REQ-CHAIN-22): what `keel chain` queues, and what ship gates a `keel/<ID>`
 * branch with when nothing is queued (REQ-SHIP-26): the card's title, then its `kind`, `size`,
 * `paths` (new files keep ` (new)`), `allowEdits`, `approvedEdits` (REQ-SHIP-32), `acceptance` and `heldOut` as `keel run`
 * gated them (a record from before `approvedEdits` was kept has none), then its text
 * without its own header lines or keel block, so no field is given twice and the text cannot undo the parse.
 */
export function builtCardText(card) {
  const paths = card.paths.map((p) => ((card.newPaths ?? []).includes(p) ? `${p} (new)` : p));
  const header = [
    `kind: ${card.kind}`,
    `size: ${card.size}`,
    ...(paths.length ? [`paths: ${fieldList(paths)}`] : []),
    ...(card.allowEdits.length ? [`allowEdits: ${fieldList(card.allowEdits)}`] : []),
    ...(card.approvedEdits?.length ? [`approvedEdits: ${fieldList(card.approvedEdits)}`] : []),
    ...(card.acceptance?.length ? [`acceptance: ${card.acceptance.join(', ')}`] : []),
    ...(card.heldOut ? [`heldOut: ${card.heldOut}`] : []),
    ...(card.testScope === 'full' ? ['testScope: full'] : []),
  ];
  // Header lines are read only before the first `## ` (config.js parseCard); a body line that looks like one stays.
  const text = (card.text ?? '').replace(KEEL_BLOCKS, '');
  const cut = text.search(/^## /m);
  const [head, body] = cut === -1 ? [text, ''] : [text.slice(0, cut), text.slice(cut)];
  const rest = `${head.replace(/^#\s+.*(?:\n|$)/m, '').replace(FIELD_LINE, '')}${body}`.trim();
  return `# ${card.title}\n${header.join('\n')}\n${rest ? `\n${rest}\n` : ''}`;
}

/**
 * REQ-SHIP-26: the card of a branch nothing queued. A `keel/<ID>` branch whose last `keel run` passed gets the card that
 * run was gated with (its record, REQ-CHAIN-22), so the train keeps the card's `allowEdits`; any other branch, or one
 * with no record or a record that cannot be read, gets a card derived from its commits, and the log says so.
 */
function unqueuedCard(primary, base, ref, branch) {
  const id = /^keel\/(.+)$/.exec(branch)?.[1];
  if (!id) return derivedCard(primary, base, ref, branch);
  const file = builtCardFile(primary, id);
  if (existsSync(file)) {
    let record;
    try {
      record = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      // REQ-SHIP-26: a record that cannot be read is named, and the branch ships with a derived card.
      log(`${branch}: cannot read the card record ${file}: ${e.message}; the card is derived from its commits, with no allowEdits`);
      return derivedCard(primary, base, ref, branch);
    }
    log(`${branch}: no queued card; using the card keel run ${id} was gated with`);
    return parseCard(builtCardText(record), file);
  }
  log(`${branch}: no queued card and no keel run record; the card is derived from its commits, with no allowEdits`);
  return derivedCard(primary, base, ref, branch);
}

const union = (lists) => [...new Set(lists.flat())];

/**
 * REQ-SHIP-9: copy every file under each of `sources` into `dest`, file by file. A missing or relative source, a file in
 * two sources, or an entry that is not a regular file or directory (a symlink) is the train's own visible error, raised
 * before anything is copied.
 */
export function mergeHeldOut(sources, dest) {
  const plan = [];
  const seen = new Set();
  for (const src of sources) {
    if (!isAbsolute(src) || !existsSync(src)) throw new ShipError(`held-out directory ${src} is missing`);
    for (const f of readdirSync(src, { recursive: true, withFileTypes: true })) {
      if (f.isDirectory()) continue;
      const rel = relative(src, join(f.parentPath, f.name));
      // A symlink or special file would drop out of the copy, and a train would pass without that test: refuse it.
      if (!f.isFile()) throw new ShipError(`held-out entry ${rel} in ${src} is not a regular file; copy the real file`);
      if (seen.has(rel) || existsSync(join(dest, rel))) throw new ShipError(`held-out file ${rel} is in two member cards; rename one`);
      seen.add(rel);
      plan.push([join(src, rel), join(dest, rel)]);
    }
  }
  for (const [from, to] of plan) {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to, constants.COPYFILE_EXCL);
  }
}

/**
 * One card for the train (REQ-SHIP-4): the most demanding kind, the largest size, the union of paths (unscoped when any
 * member is unscoped), allowEdits, approvedEdits (REQ-SHIP-32) and acceptance, `testScope: full` when any member has it
 * (REQ-CFG-3) or the train has two or more members (REQ-SHIP-41: each was gated on its own affected tests only), except
 * with `repoTestScope` (the base keel.json `testScope`) "runner", and every member's held-out tests merged into one
 * directory.
 */
export function combinedCard(id, members, heldOutDir, heldOutRequired, repoTestScope = null) {
  const cards = members.map((m) => m.card);
  const kind = KINDS.find((k) => cards.some((c) => c.kind === k));
  const largest = (cs) => SIZES[Math.max(...cs.map((c) => SIZES.indexOf(c.size)))];
  const held = cards.filter((c) => c.heldOut);
  const needsHeld = (c) => ['feature', 'bug'].includes(c.kind);
  // Keel wants held-out tests for a bug/feature card of a size in heldOutRequired. When no member brought any, the size
  // comes from the bug/feature members alone (each passed its own gate at its size), so a chore M plus a feature S
  // is not refused for tests nobody owed.
  let size = largest(cards);
  if (needsHeld({ kind }) && heldOutRequired.includes(size) && !held.length) size = largest(cards.filter(needsHeld));
  const paths = cards.some((c) => !c.paths.length) ? [] : union(cards.map((c) => c.paths));
  const allowEdits = union(cards.map((c) => c.allowEdits));
  // An approved path stays proved in the train even when another member's human allowEdits names it too (REQ-SHIP-32).
  const approvedEdits = union(cards.map((c) => c.approvedEdits));
  const acceptance = union(cards.map((c) => c.acceptance));
  if (held.length)
    mergeHeldOut(
      held.map((c) => c.heldOut),
      heldOutDir,
    );
  const header = [
    `kind: ${kind}`,
    `size: ${size}`,
    ...(paths.length ? [`paths: ${paths.join(', ')}`] : []),
    ...(allowEdits.length ? [`allowEdits: ${allowEdits.join(', ')}`] : []),
    ...(approvedEdits.length ? [`approvedEdits: ${approvedEdits.join(', ')}`] : []),
    ...(acceptance.length ? [`acceptance: ${acceptance.join(', ')}`] : []),
    ...(held.length ? [`heldOut: ${heldOutDir}`] : []),
    ...((cards.length > 1 && repoTestScope !== 'runner') || cards.some((c) => c.testScope === 'full') ? ['testScope: full'] : []),
  ];
  // Member text without its header lines or keel blocks: the train's header is the only scope (a block left in the text
  // would give keel a field twice, REQ-SHIP-21), and held-out paths stay out of the text.
  const body = (text) =>
    text
      .replace(new RegExp(KEEL_BLOCK.source, 'g'), '')
      .replace(new RegExp(`^(${FIELDS.join('|')}):.*\n?`, 'gm'), '')
      .replace(/^(#+ )/gm, '#$1');
  const parts = members.map((m) => `## ${m.branch}: ${m.title}\n\n${body(m.card.text)}`);
  return `# Merge train ${id}\n\n${header.join('\n')}\n\n## Members\n\n${members.map((m) => `- ${m.branch}`).join('\n')}\n\n${parts.join('\n\n')}\n`;
}

// ---- repo and state --------------------------------------------------------------------------------------------------

function repoInfo(dir) {
  if (!existsSync(dir)) throw new ShipError(`no such directory: ${dir}`, 2);
  const top = git(resolve(dir), 'rev-parse', '--show-toplevel');
  const common = resolve(top, git(top, 'rev-parse', '--git-common-dir'));
  const primary = basename(common) === '.git' ? dirname(common) : top;
  return { primary, name: basename(primary) };
}

function defaultBranch(cwd) {
  const head = () => run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd, allowFail: true }).stdout.trim();
  let ref = head();
  if (!ref) {
    run('git', ['remote', 'set-head', 'origin', '--auto'], { cwd, allowFail: true });
    ref = head();
  }
  if (!ref.startsWith('origin/'))
    throw new ShipError('cannot tell the default branch: origin/HEAD is not set (git remote set-head origin --auto)');
  return ref.slice('origin/'.length);
}

const stateDir = (name) => join(STATE, name);
const queueDir = (name) => join(stateDir(name), 'queue');
const slug = (branch) => encodeURIComponent(branch);
const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);

function queued(name) {
  const dir = queueDir(name);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(join(dir, f)))
    .sort((a, b) => a.added.localeCompare(b.added));
}

function dequeue(name, branch) {
  for (const ext of ['.json', '.card.md', '.body.md']) {
    const f = join(queueDir(name), slug(branch) + ext);
    if (existsSync(f)) unlinkSync(f);
  }
}

/** Remove a branch's queue entry, if any: `keel chain` does when it drops a branch it queued (REQ-CHAIN-24). */
export const unqueue = (repoDir, branch) => dequeue(repoInfo(repoDir).name, branch);

// ---- lock (REQ-SHIP-2) -------------------------------------------------------------------------------------------------

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const lockPid = (lock) => {
  const f = join(lock, 'pid');
  return existsSync(f) ? Number(readFileSync(f, 'utf8').trim()) || null : null;
};

/** mkdir is atomic: whoever creates `lock` owns the repo's train. A lock whose pid is gone is taken over under `lock.takeover`. */
function acquire(name) {
  const dir = stateDir(name);
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'lock');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'pid'), String(process.pid));
      return lock;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const pid = lockPid(lock);
    if (pid && alive(pid)) throw new ShipError(`${name} is busy: ship pid ${pid} holds ${lock}`, 3);
    if (!pid && Date.now() - statSync(lock).mtimeMs < STALE_MS) throw new ShipError(`${name} is busy: ${lock} is being taken`, 3);
    const takeover = `${lock}.takeover`;
    try {
      mkdirSync(takeover);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - statSync(takeover).mtimeMs > STALE_MS) rmdirSync(takeover);
      continue;
    }
    try {
      const now = lockPid(lock);
      if (existsSync(lock) && !(now && alive(now))) {
        log(`stale lock ${lock} (pid ${pid ?? 'none'} is gone); taking it over`);
        rmSync(lock, { recursive: true, force: true });
      }
    } finally {
      rmdirSync(takeover);
    }
  }
  throw new ShipError(`${name} is busy: could not take ${lock}`, 3);
}

function release(lock) {
  if (lock && existsSync(lock) && lockPid(lock) === process.pid) rmSync(lock, { recursive: true, force: true });
}

// ---- members ---------------------------------------------------------------------------------------------------------

function openPrs(cwd) {
  const out = run('gh', ['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,url,headRefName,title,body'], { cwd }).stdout;
  return JSON.parse(out || '[]');
}

/** The newer of the local branch and its pushed head (the PR's), so a branch pushed from another computer is not merged stale. */
function branchRef(cwd, branch) {
  const has = (r) => gitOk(cwd, 'rev-parse', '--verify', '-q', r);
  const local = `refs/heads/${branch}`;
  const remote = `refs/remotes/origin/${branch}`;
  if (!has(local)) return has(remote) ? { ref: remote } : { error: 'branch not found here or on origin' };
  if (!has(remote) || gitOk(cwd, 'merge-base', '--is-ancestor', remote, local)) return { ref: local };
  if (gitOk(cwd, 'merge-base', '--is-ancestor', local, remote)) return { ref: remote };
  return { error: `${branch} here and on origin have diverged; reconcile them first` };
}

/** Close an open train PR whose checks finished with a failure (REQ-SHIP-10); `out` is its `gh pr checks` output. */
function closeRedTrain(ctx, open, out) {
  const failed = out
    .split('\n')
    .filter((l) => /\bfail/i.test(l))
    .map((l) => l.split('\t')[0].trim())
    .slice(0, 10);
  const comment = `Closed by ship: checks failed (${failed.join(', ')}). Its members stay queued; fix them and ship again.`;
  run('gh', ['pr', 'close', open.url, '--comment', comment], { cwd: ctx.primary });
  run('git', ['push', '-q', 'origin', '--delete', open.headRefName], { cwd: ctx.primary, allowFail: true });
  record(ctx, { train: open.headRefName.slice(6), outcome: 'closed: checks failed', pr: open.url, failed });
  log(`closed red train PR ${open.url}: checks failed (${failed.join(', ')})`);
}

/**
 * An open train PR means a train did not finish. A red one is closed (REQ-SHIP-10). A green one whose head is still the
 * gated head that `current.json` records is merged and its members closed (REQ-SHIP-12), so one slow CI run that passed on
 * a rerun cannot block every later train. Any other open train PR is refused: ship runs no second train over it.
 * Returns the PRs it closed or merged, so the caller drops them from the open list.
 */
function settleOpenTrain(ctx, open, prs, report) {
  // gh pr checks exits 1 when a check failed, 8 while checks are pending, 0 when every check passed.
  const r = run('gh', ['pr', 'checks', open.url], { cwd: ctx.primary, allowFail: true });
  const out = `${r.stdout}${r.stderr}`;
  if (r.status === 1 && /\bfail/i.test(out)) {
    closeRedTrain(ctx, open, out);
    dropState(ctx);
    return { settled: [open], members: [] };
  }
  const refuse = (why) => new ShipError(`train PR ${open.url} is still open${why}; merge or close it, then run ship again`);
  if (r.status !== 0) throw refuse('');
  const saved = readJson(stateFile(ctx), null);
  if (saved?.pr !== open.url || !saved.head) throw refuse(' and its checks passed, but no gated head recorded for it');
  const pushed = run('git', ['rev-parse', '-q', '--verify', `refs/remotes/origin/${open.headRefName}^{commit}`], {
    cwd: ctx.primary,
    allowFail: true,
  }).stdout.trim();
  if (pushed !== saved.head) throw refuse(` with head ${pushed || 'none on origin'}, not the gated head ${saved.head}`);
  const state = run('gh', ['pr', 'view', open.url, '--json', 'mergeStateStatus', '-q', '.mergeStateStatus'], {
    cwd: ctx.primary,
  }).stdout.trim();
  if (!MERGEABLE_STATES.has(state)) throw refuse(` (merge state ${state})`);
  const members = saved.members.map((branch) => ({ branch, pr: prs.find((p) => p.headRefName === branch) ?? null }));
  finish(ctx, saved.train, members, open.url, saved.head);
  log(`finished train ${saved.train} from an earlier run`);
  // A current.json from before REQ-LED-23 has no `recorded`: its row lists the branches only.
  const recorded = saved.recorded ?? saved.members;
  record(ctx, { train: saved.train, outcome: 'merged', members: recorded, pr: open.url, sha: saved.head, earlierRun: true });
  report.merged.push(...saved.members);
  report.prs.push(open.url);
  return { settled: [open, ...members.map((m) => m.pr).filter(Boolean)], train: saved.train, members: saved.members };
}

/**
 * True when merging `sha` into `base` gives the tree of `base`: the branch adds nothing (REQ-SHIP-19). A merge that
 * conflicts (exit 1) is a change; the train reports it (REQ-SHIP-3). Any other git failure stops ship.
 */
function unchanged(cwd, base, sha) {
  const r = run('git', ['merge-tree', '--write-tree', base, sha], { cwd, allowFail: true });
  if (r.status === 1) return false;
  if (r.status !== 0) throw new ShipError(`git merge-tree ${base} ${sha} failed (exit ${r.status}):\n${`${r.stderr}${r.stdout}`.trim()}`);
  return r.stdout.split('\n')[0].trim() === git(cwd, 'rev-parse', `${base}^{tree}`);
}

/** The train's members, in order: named branches as given, else queue entries by age, then local branches with open PRs. */
function collect(ctx, named, report) {
  const { primary, name, base } = ctx;
  let prs = openPrs(primary);
  // An earlier train PR still open is closed when red, merged when green on its gated head, and otherwise refused
  // (REQ-SHIP-10, REQ-SHIP-12). With none open, a train recorded as open was closed or merged by hand: forget it.
  const open = prs.find((p) => p.headRefName.startsWith('train/'));
  // Members of the earlier train merged just now (REQ-SHIP-15): GitHub squashes, so they are never ancestors of the base.
  let finished = { members: [] };
  if (open) {
    finished = settleOpenTrain(ctx, open, prs, report);
    prs = prs.filter((p) => !finished.settled.includes(p));
  } else dropState(ctx);
  const prOf = (b) => prs.find((p) => p.headRefName === b) ?? null;
  const entries = new Map(queued(name).map((e) => [e.branch, e]));
  const failed = readJson(join(stateDir(name), 'failed.json'), {});
  let branches;
  if (named.length) branches = named;
  else {
    const local = new Set(git(primary, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean));
    const withPr = prs
      .filter((p) => local.has(p.headRefName) && !entries.has(p.headRefName))
      .sort((a, b) => a.number - b.number)
      .map((p) => p.headRefName);
    branches = [...entries.keys(), ...withPr].filter((b) => b !== base);
  }
  const members = [];
  for (const branch of branches) {
    if (finished.members.includes(branch)) {
      log(`${branch}: merged by train ${finished.train} from an earlier run; not trained again`);
      continue;
    }
    const { ref, error } = branchRef(primary, branch);
    if (error) {
      report.skipped.push({ branch, reason: error });
      continue;
    }
    const sha = git(primary, 'rev-parse', ref);
    if (gitOk(primary, 'merge-base', '--is-ancestor', sha, `origin/${base}`)) {
      log(`${branch}: already in origin/${base}; leaving the queue`);
      dequeue(name, branch);
      continue;
    }
    // REQ-SHIP-17, REQ-SHIP-19: a branch whose change already reached the base would run the whole gate for nothing and
    // fail (red-proof, held-out, or `changes`). After a squash merge the branch keeps its old merge base, so a three-dot
    // diff still shows the change; merging it into the base and comparing trees catches it, main merged back or not.
    if (unchanged(primary, `origin/${base}`, sha)) {
      log(`${branch} has no change against origin/${base}; dropped from the queue`);
      dequeue(name, branch);
      continue;
    }
    if (!named.length && failed[branch]?.sha === sha) {
      report.skipped.push({ branch, reason: `failed train ${failed[branch].train} at stage ${failed[branch].stage}; push a fix` });
      continue;
    }
    const entry = entries.get(branch);
    const pr = prOf(branch);
    const card = entry ? parseCard(readFileSync(entry.card, 'utf8'), entry.card) : unqueuedCard(primary, `origin/${base}`, ref, branch);
    members.push({
      branch,
      ref,
      sha,
      card,
      pr,
      title: entry?.title ?? pr?.title ?? branch,
      body: entry ? readFileSync(entry.body, 'utf8') : (pr?.body ?? ''),
    });
  }
  return members;
}

// ---- train -----------------------------------------------------------------------------------------------------------

/** A temp worktree of origin/<base> with the shared dependency dirs linked from the primary checkout, as keel run does. */
function keelConfig(primary, base) {
  const shown = run('git', ['show', `origin/${base}:keel.json`], { cwd: primary, allowFail: true });
  return shown.status === 0 ? JSON.parse(shown.stdout) : {};
}

function worktree(ctx) {
  const { primary, base, scratch, config } = ctx;
  const wt = join(mkdtempSync(join(scratch, 'train-')), 'wt');
  git(primary, 'worktree', 'add', '-q', '--detach', wt, `origin/${base}`);
  if (!config.install) {
    const dirs = config.shareDirs ?? ['node_modules', '.venv'];
    const exclude = resolve(primary, git(primary, 'rev-parse', '--git-common-dir'), 'info', 'exclude');
    const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    const missing = dirs.map((d) => `/${d}`).filter((e) => !current.split('\n').includes(e));
    if (missing.length) {
      mkdirSync(dirname(exclude), { recursive: true });
      appendFileSync(exclude, `${current.endsWith('\n') || !current ? '' : '\n'}${missing.join('\n')}\n`);
    }
    for (const d of dirs) if (existsSync(join(primary, d)) && !existsSync(join(wt, d))) symlinkSync(join(primary, d), join(wt, d));
  }
  return wt;
}

function dropWorktree(primary, wt) {
  run('git', ['worktree', 'remove', '--force', wt], { cwd: primary, allowFail: true });
  rmSync(dirname(wt), { recursive: true, force: true }); // the exact mkdtemp directory made for this worktree
  run('git', ['worktree', 'prune'], { cwd: primary, allowFail: true });
}

/**
 * keel.json `generated` (REQ-SHIP-30): build output path to the command that builds it, and the `workerEnvAllow` names
 * its command keeps (REQ-RUN-12). ship reads keel.json raw, so it checks both as keel's config does before it runs one.
 */
function rebuildPolicy(config) {
  const generated = config.generated ?? {};
  const isTable = generated !== null && typeof generated === 'object' && !Array.isArray(generated);
  if (!isTable || !Object.values(generated).every((v) => typeof v === 'string' && v.trim()))
    throw new ShipError('keel.json: "generated" must be a table of path to command');
  for (const p of Object.keys(generated))
    if (p.split('/').some((seg) => ['', '.', '..'].includes(seg)))
      throw new ShipError(`keel.json: generated path "${p}" must be relative inside the repo, as git prints it`);
  const envAllow = config.workerEnvAllow ?? [];
  if (!Array.isArray(envAllow) || !envAllow.every((v) => typeof v === 'string'))
    throw new ShipError('keel.json: "workerEnvAllow" must be an array of strings');
  return { generated, envAllow, install: config.install };
}

/**
 * REQ-SHIP-30: the merge stopped on conflicts in `files`, every one a key of `generated`: take the train's copy of each,
 * run its command in the train worktree, stage the result and finish the merge. False (the caller aborts the merge) when
 * a copy cannot be taken, a command exits non-zero, or a commit hook refuses the merge (REQ-SHIP-31). The train worktree
 * of a repo with an `install` command has no packages, so that command runs first (REQ-SHIP-35).
 */
function rebuildGenerated(wt, branch, files, { generated, envAllow, install }) {
  for (const f of files) {
    const ours = run('git', ['checkout', '--ours', '--', f], { cwd: wt, allowFail: true });
    if (ours.status !== 0) {
      log(`${branch}: the train has no copy of generated ${f}: ${`${ours.stderr}${ours.stdout}`.trim()}`);
      return false;
    }
  }
  const commands = [...new Set(files.map((f) => generated[f]))];
  for (const cmd of install ? [install, ...commands] : commands) {
    const built = files.filter((f) => generated[f] === cmd).join(', ');
    log(`${branch}: ${built ? `rebuilding ${built} with` : 'installing with'} \`${cmd}\``);
    // Branch code runs here (`npm run bundle` reads the merged package.json): no secrets, as for keel's checks (REQ-RUN-12).
    const r = run('sh', ['-c', cmd], { cwd: wt, allowFail: true, env: checkEnv(process.env, envAllow) });
    if (r.status !== 0) {
      const tail = `${r.stderr}${r.stdout}`.trim().split('\n').slice(-8).join('\n');
      log(`${branch}: \`${cmd}\` exited ${r.status}${tail ? `:\n${tail}` : ''}`);
      return false;
    }
  }
  git(wt, 'add', '--', ...files);
  const commit = run('git', ['commit', '-q', '--no-edit'], { cwd: wt, allowFail: true }); // hooks run: never bypassed
  if (commit.status !== 0) {
    log(`${branch}: the merge commit failed: ${`${commit.stderr}${commit.stdout}`.trim()}`);
    return false;
  }
  // The command may leave other files changed or new; the train is the commit, so the next merge starts clean.
  git(wt, 'checkout', '-q', '--', '.');
  git(wt, 'clean', '-fdq');
  return true;
}

/**
 * Merge each member in turn; a member that conflicts is aborted and returned with its conflicting files (REQ-SHIP-3),
 * unless every conflicting file is a `generated` one that its command rebuilt (REQ-SHIP-30, REQ-SHIP-31).
 */
function mergeAll(wt, members, id, policy) {
  const merged = [];
  const conflicts = [];
  for (const m of members) {
    const r = run('git', ['merge', '--no-ff', '--no-edit', '-m', `Merge ${m.branch} into train ${id}`, m.sha], {
      cwd: wt,
      allowFail: true,
    });
    if (r.status === 0) {
      merged.push(m);
      continue;
    }
    const files = run('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: wt, allowFail: true })
      .stdout.trim()
      .split('\n')
      .filter(Boolean);
    const rebuild = files.length > 0 && files.every((f) => Object.hasOwn(policy.generated, f));
    if (rebuild && rebuildGenerated(wt, m.branch, files, policy)) {
      merged.push(m);
      continue;
    }
    run('git', ['merge', '--abort'], { cwd: wt, allowFail: true });
    if (rebuild) git(wt, 'clean', '-fdq'); // the new files a failed generated command left behind
    if (!files.length) throw new ShipError(`merging ${m.branch} failed without a conflict:\n${`${r.stderr}${r.stdout}`.trim()}`);
    conflicts.push({ branch: m.branch, reason: `conflicts with the train in ${files.join(', ')}`, files });
  }
  return { merged, conflicts };
}

/**
 * Push the train tip (REQ-SHIP-4). A repo's `pre-push` hook often runs its whole suite, so while git would run one here
 * the push holds a machine-wide gate slot, as `keel test` does (REQ-SLOT-2). A refused push keeps its whole output in a
 * file: the last lines alone name no failing test (REQ-SHIP-37).
 */
function pushTrain(ctx, wt, id, branch) {
  const push = () => run('git', ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`], { cwd: wt, allowFail: true });
  const hook = resolve(wt, git(wt, 'rev-parse', '--git-path', 'hooks/pre-push'));
  const slot = { dir: join(keelStateDir(), 'locks'), cap: fixedSlots(), log, holdMs: OPEN_HOLD_MS };
  const r = existsSync(hook) ? withGateSlot(slot, push) : push();
  if (r.status === 0) return;
  const out = `${r.stderr}${r.stdout}`.trim();
  const file = join(stateDir(ctx.name), `push-${id}.log`);
  writeFileSync(file, `${out}\n`);
  throw new ShipError(`git push of ${branch} failed (exit ${r.status}); whole output in ${file}:\n${out.split('\n').slice(-8).join('\n')}`);
}

/**
 * One `keel gate` on the train tip with the combined card; the failing stage comes from keel's `keel: FAIL <stage>` lines
 * (REQ-SHIP-14). `timeout`: that line names the rule `command-timeout`, so the stage ran out of time (REQ-SHIP-38).
 * `slept`: it names the rule `host-slept`, so the machine slept through the stage's run and its rerun (REQ-SHIP-43).
 * `replaced`: it names the rule `node-replaced`, so the gate's node was deleted while the stage ran (REQ-SHIP-45).
 */
async function gate(ctx, wt, members, id, status) {
  const dir = mkdtempSync(join(ctx.scratch, 'card-'));
  const heldOut = join(dir, 'heldout');
  const card = join(dir, `train-${id}.md`);
  writeFileSync(card, combinedCard(id, members, heldOut, ctx.config.heldOutRequired ?? ['M', 'L'], ctx.config.testScope));
  const args = ['gate', '--base', `origin/${ctx.base}`, '--card', card, '--repo', wt, ...(status ? ['--status'] : [])];
  const anyway = ctx.redMain ? `; --red-main: main red since ${ctx.redMain.sha.slice(0, 7)} (${ctx.redMain.issue})` : ''; // REQ-SHIP-44
  log(`gate ${id}: keel ${args.join(' ')} (${members.length} branch${members.length === 1 ? '' : 'es'}${anyway})`);
  let r;
  try {
    r = await runStoppable('keel', args, { cwd: wt, echo: true }); // a signal stops the gate and ship (REQ-SHIP-42)
  } finally {
    rmSync(dir, { recursive: true, force: true }); // the exact mkdtemp directory made for this card
  }
  const out = `${r.stdout}${r.stderr}`;
  const line = /^(?:keel: )?FAIL (\S+)(.*)$/m.exec(out);
  const stage = line?.[1] ?? (r.status === 0 ? null : `exit ${r.status}`);
  const rule = (name) => r.status !== 0 && new RegExp(`"rule"\\s*:\\s*"${name}"`).test(line?.[2] ?? '');
  return { pass: r.status === 0, stage, timeout: rule('command-timeout'), slept: rule('host-slept'), replaced: rule('node-replaced') };
}

/** A train of the first `members` on a fresh worktree; returns the gate result (a sub-train of a train that merged cleanly). */
async function gatePrefix(ctx, members, id) {
  const wt = worktree(ctx);
  try {
    const { merged, conflicts } = mergeAll(wt, members, id, rebuildPolicy(ctx.config));
    if (conflicts.length || merged.length !== members.length) throw new ShipError(`bisect ${id}: the sub-train no longer merges cleanly`);
    return await gate(ctx, wt, members, id, false);
  } finally {
    dropWorktree(ctx.primary, wt);
  }
}

/**
 * The train failed: find the first member whose addition makes it fail, by halves (REQ-SHIP-6). The first half is gated
 * on its own; if it passes the culprit is in the second half, gated on top of the first; and so on. log2(n) gates.
 */
async function bisect(ctx, members, id, stage) {
  let lo = 0;
  let hi = members.length;
  let culpritStage = stage;
  let step = 0;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const part = members.slice(0, mid);
    const r = await gatePrefix(ctx, part, `${id}-bisect-${++step}`);
    if (r.slept || r.replaced) return r; // REQ-SHIP-43, REQ-SHIP-45
    log(`bisect ${id}: ${part.map((m) => m.branch).join(', ')} ${r.pass ? 'PASS' : `FAIL at stage ${r.stage}`}`);
    if (r.pass) lo = mid;
    else {
      hi = mid;
      culpritStage = r.stage;
    }
  }
  if (hi > 1) return { culprit: members[hi - 1], stage: culpritStage }; // the prefix before it passed: proven
  // The first member fails on its own. Any other member that passes alone shows the base and the environment work, so
  // the first member is the culprit. When every member fails alone, the base or the environment (a broken check, every
  // reviewer out) is the likely cause and nobody is blamed. A lone member has nothing to compare with and is blamed.
  for (const m of members.slice(1)) {
    const r = await gatePrefix(ctx, [m], `${id}-bisect-${++step}`);
    if (r.slept || r.replaced) return r; // REQ-SHIP-43, REQ-SHIP-45
    log(`bisect ${id}: ${m.branch} alone ${r.pass ? 'PASS' : `FAIL at stage ${r.stage}`}`);
    if (r.pass) return { culprit: members[0], stage: culpritStage };
  }
  return { culprit: members.length === 1 ? members[0] : null, stage: culpritStage };
}

function trainId(cwd, name) {
  const date = new Date().toISOString().slice(0, 10);
  const remote = run('git', ['ls-remote', '--heads', 'origin', `refs/heads/train/${date}-*`], { cwd }).stdout;
  const used = [...remote.matchAll(/refs\/heads\/train\/\d{4}-\d{2}-\d{2}-(\d+)/g)].map((m) => Number(m[1]));
  for (const row of resultRows(name)) {
    const n = /^(\d{4}-\d{2}-\d{2})-(\d+)/.exec(row.train ?? '');
    if (n && n[1] === date) used.push(Number(n[2]));
  }
  return `${date}-${Math.max(0, ...used) + 1}`;
}

const TYPE = { feature: 'feat', bug: 'fix' };
function prTitle(id, members) {
  if (members.length === 1) return members[0].title;
  const kinds = members.map((m) => m.card.kind);
  const type = kinds.includes('feature') ? TYPE.feature : kinds.includes('bug') ? TYPE.bug : 'chore';
  return `${type}: merge train ${id} (${members.length} PRs)`;
}

/**
 * A member's body with a `Closes <ID>` line added when its branch is a `keel/<ID>` build of a Linear issue and the body
 * does not already name that issue: keel pushes such branches without a PR, so the body is empty and Linear never
 * closed the issue (REQ-SHIP-23; nightstack BUI-2512, 2569, 2571, 2583 stayed In Review after their trains merged).
 */
export function memberBody(branch, body) {
  const text = body.trim();
  const id = /^keel\/([A-Z][A-Z0-9]*-\d+)$/.exec(branch)?.[1];
  if (!id || new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+${id}\\b`, 'i').test(text)) return text;
  return text ? `${text}\n\nCloses ${id}` : `Closes ${id}`;
}

/** Every member's title, PR, and body, so every Closes/Refs line reaches the train PR (REQ-SHIP-5). */
function prBody(id, members) {
  const head = `Merge train ${id}: ${members.length} branch${members.length === 1 ? '' : 'es'}, gated together by one \`keel gate\` on this head.\n\n${members
    .map((m) => `- \`${m.branch}\`${m.pr ? ` (#${m.pr.number})` : ''}: ${m.title}`)
    .join('\n')}`;
  const parts = members.map(
    (m) => `## ${m.title}\n\nBranch \`${m.branch}\`${m.pr ? `, PR #${m.pr.number}` : ''}\n\n${memberBody(m.branch, m.body)}`,
  );
  return `${head}\n\n${parts.join('\n\n')}\n`;
}

/**
 * The train PR's state and head, asked only when GitHub calls its merge state UNKNOWN, as it does for a PR that is no
 * longer open (REQ-SHIP-33, REQ-SHIP-34). An answer without `state` counts as open.
 */
function prState(cwd, pr) {
  const text = run('gh', ['pr', 'view', pr, '--json', 'state,headRefOid'], { cwd }).stdout.trim();
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    // REQ-SHIP-33: only a parse failure lands here, and it stops ship with gh's answer.
    throw new ShipError(`gh pr view ${pr} --json state,headRefOid did not answer JSON: ${text.split('\n')[0]}`);
  }
  return { state: answer?.state ?? 'OPEN', head: answer?.headRefOid ?? '' };
}

// The first 100 review threads and the first comment of each [GitHub's GraphQL page limit is 100]; a PR with more threads
// is not read past them, and ship then waits as before (REQ-SHIP-40).
const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes {
    isResolved isOutdated path line originalLine comments(first: 1) { nodes { author { login } body } }
  } } } }
}`;

/**
 * REQ-SHIP-39, REQ-SHIP-40: each unresolved review thread of `pr` that is not outdated, as
 * `<path>:<line> <author>: <first line of the comment>`, or an `error` when GitHub's answer cannot be read.
 */
function openThreads(cwd, pr) {
  const m = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(pr);
  if (!m) return { error: `${pr} is not a pull request URL` };
  const [, host, owner, name, number] = m;
  // --raw-field sends a string, --field turns `number` into the Int the query needs.
  const fields = [`query=${THREADS_QUERY}`, `owner=${owner}`, `name=${name}`].flatMap((f) => ['--raw-field', f]);
  const r = run('gh', ['api', 'graphql', '--hostname', host, ...fields, '--field', `number=${number}`], { cwd, allowFail: true });
  const first = (text) => text.trim().split('\n')[0];
  if (r.status !== 0) return { error: `gh api graphql failed (exit ${r.status}): ${first(`${r.stderr}${r.stdout}`)}` };
  let nodes;
  try {
    nodes = JSON.parse(r.stdout).data.repository.pullRequest.reviewThreads.nodes;
  } catch {
    // REQ-SHIP-40: only an answer that is not JSON, or JSON without the threads, lands here; ship waits as before.
    return { error: `gh api graphql did not answer the review threads: ${first(r.stdout)}` };
  }
  if (!Array.isArray(nodes)) return { error: 'gh api graphql did not answer a list of review threads' };
  return {
    threads: nodes
      // GraphQL types `nodes` as `[PullRequestReviewThread]`: an element is null for a thread the token cannot see.
      .filter((t) => t && !t.isResolved && !t.isOutdated)
      .map((t) => {
        const comment = t.comments?.nodes?.[0];
        const line = t.line ?? t.originalLine;
        return `${t.path}${line === null || line === undefined ? '' : `:${line}`} ${comment?.author?.login ?? 'ghost'}: ${first(comment?.body ?? '')}`;
      }),
  };
}

/**
 * Wait until GitHub can merge the train PR at the gated head `sha`. Returns `'merged'` when GitHub merged it at that
 * head meanwhile (its auto-merge fired, REQ-SHIP-33); a PR closed or merged at another head stops ship (REQ-SHIP-34).
 * A PR BLOCKED with every check passed and an unresolved review thread stops ship at once (REQ-SHIP-39).
 * Returns `'behind'` when GitHub calls the PR BEHIND its base and no check of it failed (REQ-SHIP-46).
 */
async function waitChecks(cwd, pr, sha) {
  let unregistered = 0;
  let blocked = 0;
  let threadsUnread = false;
  for (;;) {
    // Watch every check, not only the required ones: a required aggregate check (games' `summary`) registers only after
    // the jobs it waits on finish, so `--required` can report nothing for longer than any fixed wait (REQ-SHIP-5).
    const r = await runStoppable('gh', ['pr', 'checks', pr, '--watch'], { cwd }); // a signal keeps the train PR (REQ-SHIP-42)
    const out = `${r.stdout}${r.stderr}`;
    // A new PR reports no checks until CI registers them; GitHub calls a PR with no required checks CLEAN meanwhile,
    // so wait for checks to appear before asking it (REQ-SHIP-5). After 20 polls the repo has no checks at all.
    if (/no checks reported/i.test(out) && unregistered++ < 20) {
      await pause(POLL_MS);
      continue;
    }
    // GitHub, not the check list, decides whether the PR can merge.
    const state = run('gh', ['pr', 'view', pr, '--json', 'mergeStateStatus', '-q', '.mergeStateStatus'], { cwd }).stdout.trim();
    if (MERGEABLE_STATES.has(state)) return 'open';
    if (state === 'UNKNOWN') {
      const now = prState(cwd, pr);
      if (now.state === 'MERGED' && now.head === sha) return 'merged';
      if (now.state !== 'OPEN')
        throw new ShipError(
          `${pr} is ${now.state} at ${now.head || 'an unknown head'}, not merged at the gated head ${sha}; its members stay queued`,
        );
    }
    const nothingFailed = r.status === 0 || /no checks reported/i.test(out);
    // REQ-SHIP-46: BEHIND is main moved after the train was built, which no wait cures; gh exits 8 while checks are pending.
    if (state === 'BEHIND' && (nothingFailed || r.status === 8)) return 'behind';
    if (!WAITING_STATES.has(state) || !nothingFailed) {
      throw new ShipError(
        `required checks failed on ${pr} (merge state ${state}); the train PR stays open:\n${out.trim().split('\n').slice(-10).join('\n')}`,
      );
    }
    // Branch protection's conversation rule blocks a PR with an unresolved thread, and no check names it (REQ-SHIP-39).
    // Asked at each poll: a review bot can post one while ship waits.
    if (state === 'BLOCKED') {
      const read = openThreads(cwd, pr);
      if (read.error && !threadsUnread) log(`could not read the review threads of ${pr}: ${read.error}`);
      threadsUnread ||= Boolean(read.error);
      if (read.threads?.length)
        throw new ShipError(
          `${pr} is BLOCKED by ${read.threads.length} unresolved review thread(s); resolve them, then run ship again; the train PR stays open:\n${read.threads.join('\n')}`,
        );
    }
    if (++blocked > BLOCKED_POLLS) {
      throw new ShipError(`${pr} is still ${state} after every reported check passed and ${BLOCKED_POLLS} polls; the train PR stays open`);
    }
    await pause(POLL_MS); // a required check has not registered yet
  }
}

/**
 * Open the train PR, retrying a failed `gh pr create` (REQ-SHIP-11). Before each retry it looks for an open PR from
 * the train branch, because GitHub can create the PR and still report an error; that PR is used, never a second one.
 */
async function createPr(ctx, branch, title, bodyFile) {
  for (let attempt = 1; ; attempt++) {
    const r = run('gh', ['pr', 'create', '--base', ctx.base, '--head', branch, '--title', title, '--body-file', bodyFile], {
      cwd: ctx.primary,
      allowFail: true,
    });
    if (r.status === 0) return r.stdout.trim().split('\n').pop();
    // The lookup can fail in the same outage: then no PR is known, and the next try asks again.
    const found = run('gh', ['pr', 'list', '--state', 'open', '--head', branch, '--json', 'url,headRefName'], {
      cwd: ctx.primary,
      allowFail: true,
    });
    const existing = found.status === 0 ? JSON.parse(found.stdout || '[]').find((p) => p.headRefName === branch) : null;
    if (existing) {
      log(`gh pr create failed, but ${existing.url} is open from ${branch}; using it`);
      return existing.url;
    }
    const tail = `${r.stderr}${r.stdout}`.trim().split('\n').slice(-8).join('\n');
    if (attempt >= CREATE_TRIES)
      throw new ShipError(`gh pr create failed ${attempt} times (exit ${r.status}); ${branch} is pushed and gated:\n${tail}`);
    const wait = POLL_MS * 2 ** (attempt - 1);
    log(`gh pr create failed (try ${attempt} of ${CREATE_TRIES}), trying again in ${Math.round(wait / 1000)} s: ${tail.split('\n').pop()}`);
    await pause(wait);
  }
}

async function deliver(ctx, wt, members, id, branch) {
  const sha = git(wt, 'rev-parse', 'HEAD');
  const bodyFile = join(dirname(wt), 'pr-body.md');
  writeFileSync(bodyFile, prBody(id, members));
  const url = await createPr(ctx, branch, prTitle(id, members), bodyFile);
  log(`train PR ${url}`);
  // The gated head is recorded with the open PR, so a later run can finish this train when its checks pass (REQ-SHIP-12),
  // and `recorded` is the member list that run's row gives (REQ-LED-23).
  writeState(ctx, {
    train: id,
    branch,
    members: members.map((m) => m.branch),
    recorded: memberList(members),
    pr: url,
    head: sha,
    step: 'checks',
  });
  const end = await waitChecks(ctx.primary, url, sha);
  if (end === 'behind') {
    closeMoved(ctx, id, url, branch);
    return { pr: url, sha, behind: true };
  }
  finish(ctx, id, members, url, sha, end === 'merged');
  return { pr: url, sha };
}

/**
 * REQ-SHIP-46: GitHub cannot merge the gated head of a train PR that is BEHIND its base, so close the PR with a comment
 * that main moved and delete its train branch; its members stay queued for a train on the new base.
 */
function closeMoved(ctx, id, url, branch) {
  const why = `origin/${ctx.base} moved while train ${id} gated (merge state BEHIND)`;
  const comment = `Closed by ship: ${why}, so GitHub cannot merge this gated head. Its members stay queued for a train on the new ${ctx.base}.`;
  run('gh', ['pr', 'close', url, '--comment', comment], { cwd: ctx.primary });
  run('git', ['push', '-q', 'origin', '--delete', branch], { cwd: ctx.primary, allowFail: true });
  dropState(ctx);
  log(`closed train PR ${url}: ${why}`);
}

/**
 * `gh pr merge` at the gated head. True when it merged; false when it failed because GitHub's auto-merge merged that same
 * head after the last look at the PR (REQ-SHIP-36). Any other failure stops ship with gh's answer.
 */
function mergePr(cwd, url, sha) {
  const r = run('gh', ['pr', 'merge', url, '--squash', '--match-head-commit', sha], { cwd, allowFail: true });
  if (r.status === 0) return true;
  const failure = `gh pr merge ${url} --squash --match-head-commit ${sha} failed (exit ${r.status}):\n${(r.stderr || r.stdout).trim()}`;
  log(failure); // shown even when the question below fails too
  const now = prState(cwd, url);
  if (now.state === 'MERGED' && now.head === sha) return false;
  throw new ShipError(failure);
}

/**
 * Merge the train PR at its gated head, close each member PR, drop the members from the queue, fast-forward (REQ-SHIP-5).
 * `merged`: GitHub merged it at that head on its own, so there is nothing to merge (REQ-SHIP-33).
 */
function finish(ctx, id, members, url, sha, merged = false) {
  const alreadyMerged = merged || !mergePr(ctx.primary, url, sha);
  dropState(ctx);
  log(alreadyMerged ? `${url} was already merged at ${sha}` : `merged ${url} at ${sha}`);
  for (const m of members) {
    if (m.pr) closeMember(ctx, m.pr.number, `Merged in merge train ${id}: ${url}`);
    dequeue(ctx.name, m.branch);
  }
  git(ctx.primary, 'fetch', '-q', 'origin');
  const current = run('git', ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: ctx.primary, allowFail: true }).stdout.trim();
  const dirty = git(ctx.primary, 'status', '--porcelain', '--untracked-files=no');
  if (current === ctx.base && !dirty && gitOk(ctx.primary, 'merge', '--ff-only', '-q', `origin/${ctx.base}`))
    log(`fast-forwarded ${ctx.primary} to origin/${ctx.base}`);
  else log(`${ctx.primary} not fast-forwarded (on ${current || 'a detached HEAD'}${dirty ? ', with changes' : ''})`);
}

/**
 * Close a member PR after its train merged (REQ-SHIP-22). A member GitHub merged on its own meanwhile (its auto-merge
 * fired) has nothing to close; any other failure still stops the run.
 */
function closeMember(ctx, number, comment) {
  const r = run('gh', ['pr', 'close', String(number), '--comment', comment], { cwd: ctx.primary, allowFail: true });
  if (r.status === 0) return;
  if (/already merged/i.test(`${r.stderr}${r.stdout}`)) {
    log(`#${number} was already merged; nothing to close`);
    return;
  }
  throw new ShipError(`gh pr close ${number} failed (exit ${r.status}):\n${(r.stderr || r.stdout).trim()}`);
}

const stateFile = (ctx) => join(stateDir(ctx.name), 'current.json');
const dropState = (ctx) => rmSync(stateFile(ctx), { force: true });

function writeState(ctx, state) {
  writeFileSync(stateFile(ctx), JSON.stringify({ ...state, pid: process.pid, at: new Date().toISOString() }, null, 2));
}

/**
 * A train row's member list (REQ-LED-23): each member's branch, or `{ branch, prevents }` for a member whose card's
 * Prevention names a recur class, so a row with no such member is as before.
 */
function memberList(members) {
  return members.map((m) => {
    const prevents = recurClass(m.card?.text);
    return prevents ? { branch: m.branch, prevents } : m.branch;
  });
}

/** The branch of a train row's member entry (`memberList`); older rows hold branch names only. */
const memberBranch = (m) => (typeof m === 'string' ? m : m.branch);

/** The rows `record` wrote to a repo's `results.jsonl`, oldest first; none when no train has run. */
function resultRows(name) {
  const file = join(stateDir(name), 'results.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/**
 * The branches of `<repo-dir>`'s merged train rows, each with the train head it merged at (REQ-CHAIN-29): one
 * `{ branch, sha }` per member of a row with `outcome: "merged"` and a hex `sha`.
 */
export function mergedBranches(repoDir) {
  return resultRows(repoInfo(repoDir).name)
    .filter((row) => row.outcome === 'merged' && /^[0-9a-f]{7,64}$/.test(row.sha ?? '') && Array.isArray(row.members))
    .flatMap((row) => row.members.map((m) => ({ branch: memberBranch(m), sha: row.sha })));
}

function record(ctx, result) {
  appendFileSync(
    join(stateDir(ctx.name), 'results.jsonl'),
    `${JSON.stringify({ at: new Date().toISOString(), base: ctx.base, ...(ctx.redMain ? { redMain: ctx.redMain } : {}), ...result })}\n`,
  );
}

function markFailed(ctx, member, train, stage) {
  const file = join(stateDir(ctx.name), 'failed.json');
  const failed = readJson(file, {});
  failed[member.branch] = { sha: member.sha, train, stage, at: new Date().toISOString() };
  writeFileSync(file, JSON.stringify(failed, null, 2));
}

/**
 * REQ-SHIP-44: while the repo's main nightly is red with its fix issue named (`redMain`, REQ-POLL-4), a train of any
 * other branch would stack more changes on a break the gates did not see. Returns the held line, or null when the train
 * may go: main is not red, the train is only `keel/<ID>` of that issue, or `--red-main` was given (then `ctx.redMain`
 * is set, so the train's gate line and results name it).
 */
function heldByRedMain(ctx, members, anyway) {
  const red = redMain(ctx.primary);
  if (!red || !members.length || members.every((m) => m.branch === `keel/${red.issue}`)) return null;
  if (anyway) {
    ctx.redMain = red;
    return null;
  }
  return `keel ship: held: main red since ${red.sha.slice(0, 7)} (${red.issue}): merge the fix first, or pass --red-main to ship anyway`;
}

async function ship(repoDir, named, { redMainOk = false } = {}) {
  const info = repoInfo(repoDir);
  const lock = acquire(info.name);
  const scratch = mkdtempSync(join(process.env.SHIP_TMPDIR ?? tmpdir(), 'ship-'));
  const cleanup = () => {
    // A train PR left open (step `checks`) stays recorded with its gated head, so a later run can finish it (REQ-SHIP-12).
    try {
      if (readJson(stateFile(info), null)?.step !== 'checks') dropState(info);
      run('git', ['worktree', 'prune'], { cwd: info.primary, allowFail: true });
      rmSync(scratch, { recursive: true, force: true }); // the exact mkdtemp directory made for this run
    } finally {
      release(lock);
    }
  };
  // REQ-SHIP-42: a signal stops the running gate and ship starts no other; the finally below cleans up, and shipCli exits 130.
  halt.signal = null;
  for (const s of SIGNALS) process.on(s, stopOn);
  try {
    git(info.primary, 'fetch', '-q', '--prune', 'origin');
    const base = defaultBranch(info.primary);
    const ctx = { ...info, base, scratch, config: keelConfig(info.primary, base) };
    const report = { merged: [], skipped: [], culprits: [], prs: [], dropped: [] };
    let members = collect(ctx, named, report);
    const held = heldByRedMain(ctx, members, redMainOk);
    if (held) {
      process.stderr.write(`${held}\n`);
      return 4;
    }
    let moved = 0; // trains closed because main moved while they gated (REQ-SHIP-46)
    while (members.length) {
      await checkpoint(); // a signal during a sync step: push and gate no train (REQ-SHIP-42)
      const id = trainId(info.primary, info.name);
      const branch = `train/${id}`;
      writeState(ctx, { train: id, branch, members: members.map((m) => m.branch), step: 'merge' });
      const wt = worktree(ctx);
      try {
        const { merged, conflicts } = mergeAll(wt, members, id, rebuildPolicy(ctx.config));
        for (const c of conflicts) log(`skip ${c.branch}: ${c.reason}`);
        report.skipped.push(...conflicts);
        if (!merged.length) {
          record(ctx, { train: id, outcome: 'empty', skipped: conflicts });
          break;
        }
        writeState(ctx, { train: id, branch, members: merged.map((m) => m.branch), step: 'gate' });
        pushTrain(ctx, wt, id, branch);
        let g = await gate(ctx, wt, merged, id, true);
        // REQ-SHIP-38: a stage that ran out of time is not a test failure, so it blames no branch; gate the same train once more.
        if (g.timeout && !g.slept && !g.replaced) {
          log(`gate ${id}: stage ${g.stage} ran out of time (command-timeout), not a test failure; gating the train again`);
          g = await gate(ctx, wt, merged, id, true);
        }
        // REQ-SHIP-38, REQ-SHIP-43, REQ-SHIP-45: no test result, so no bisect and no blame. A host-slept stage already ran
        // twice in the gate (REQ-GATE-122), so it is not gated again; nor is a node-replaced one (REQ-GATE-123).
        const blocked = g.replaced
          ? `train ${id}: node was replaced while stage ${g.stage} ran (node-replaced): ship again; nobody is blamed and every member stays queued`
          : g.slept
            ? `train ${id}: the machine slept through two runs of stage ${g.stage} (host-slept): keep it awake while a train gates; nobody is blamed and every member stays queued`
            : g.timeout
              ? `train ${id}: stage ${g.stage} ran out of time twice (command-timeout): the machine is likely loaded (run keel doctor); nobody is blamed and every member stays queued`
              : null;
        if (blocked) {
          git(wt, 'push', '-q', 'origin', '--delete', branch); // only the train branch this run pushed
          log(`gate ${blocked}`);
          report.blocked = blocked;
          record(ctx, { train: id, outcome: 'blocked', members: memberList(merged), stage: g.stage, skipped: conflicts });
          break;
        }
        if (g.pass) {
          let done;
          try {
            done = await deliver(ctx, wt, merged, id, branch);
          } catch (e) {
            if (e instanceof Stopped) throw e; // not a result of the train: its PR stays open for a later run (REQ-SHIP-12)
            record(ctx, {
              train: id,
              outcome: 'not merged',
              members: memberList(merged),
              skipped: conflicts,
              error: e.message.split('\n')[0],
            });
            throw e;
          }
          if (done.behind) {
            const closed = { train: id, outcome: 'closed: main moved', members: memberList(merged), pr: done.pr, sha: done.sha };
            record(ctx, { ...closed, skipped: conflicts });
            // REQ-SHIP-46: main moved twice while a train gated: it is busy, so stop instead of racing it; nobody is blamed.
            if (++moved > 1) {
              const why = `train ${id}: main moved twice while the train gated (merge state BEHIND): ship again; nobody is blamed and every member stays queued`;
              log(why);
              report.blocked = why;
              record(ctx, { train: id, outcome: 'blocked', members: memberList(merged), reason: 'main moved twice', skipped: conflicts });
              break;
            }
            log(`train ${id}: origin/${base} moved while it gated; building the train again on the new origin/${base}`);
            git(info.primary, 'fetch', '-q', '--prune', 'origin');
            ctx.config = keelConfig(info.primary, base); // the policy at the new base, as the gate reads it
            members = merged;
            continue;
          }
          report.merged.push(...merged.map((m) => m.branch));
          report.prs.push(done.pr);
          record(ctx, { train: id, outcome: 'merged', members: memberList(merged), skipped: conflicts, ...done });
          break;
        }
        git(wt, 'push', '-q', 'origin', '--delete', branch); // only the train branch this run pushed
        // REQ-SHIP-20: the train adds nothing to the base, so every bisect gate fails the same way and blames nobody.
        if (g.stage === 'changes') {
          log(`train ${id} has no change against origin/${base}; members dropped`);
          for (const m of merged) dequeue(info.name, m.branch);
          report.dropped.push(...merged.map((m) => m.branch));
          record(ctx, { train: id, outcome: 'no change', members: memberList(merged), stage: g.stage, skipped: conflicts });
          break;
        }
        log(`gate ${id}: FAIL at stage ${g.stage}; bisecting`);
        writeState(ctx, { train: id, branch, members: merged.map((m) => m.branch), step: 'bisect' });
        const { culprit, stage, slept, replaced } = await bisect(ctx, merged, id, g.stage);
        if (!culprit) {
          const why = replaced
            ? `node-replaced at stage ${stage} during bisect: ship again; nobody is blamed and every member stays queued` // REQ-SHIP-45
            : slept
              ? `host-slept at stage ${stage} during bisect; nobody is blamed and every member stays queued`
              : `every member fails alone at stage ${stage}: the base or the environment likely fails (run keel doctor); nobody is blamed`;
          log(`gate ${id}: ${why}`);
          report.blocked = why;
          record(ctx, { train: id, outcome: 'blocked', members: memberList(merged), stage, skipped: conflicts });
          break;
        }
        log(`culprit ${culprit.branch}: fails at stage ${stage}; dropped from the train`);
        markFailed(ctx, culprit, id, stage);
        report.culprits.push({ branch: culprit.branch, stage });
        record(ctx, {
          train: id,
          outcome: 'failed',
          members: memberList(merged),
          culprit: culprit.branch,
          stage,
          skipped: conflicts,
        });
        members = merged.filter((m) => m !== culprit); // re-queued: the next train runs without the culprit
      } finally {
        dropWorktree(info.primary, wt);
      }
    }
    summary(report);
    return report.culprits.length || report.skipped.length || report.blocked ? 1 : 0;
  } finally {
    for (const s of SIGNALS) process.removeListener(s, stopOn);
    cleanup();
  }
}

function summary(report) {
  if (report.blocked) log(`BLOCKED ${report.blocked}`);
  const acted = report.merged.length || report.skipped.length || report.culprits.length || report.dropped.length;
  if (!acted && !report.blocked) return log('nothing to ship');
  if (report.merged.length) log(`MERGED ${report.merged.join(', ')} via ${report.prs.join(', ')}`);
  if (report.dropped.length) log(`DROPPED ${report.dropped.join(', ')}: the train had no change against the base`);
  for (const c of report.culprits) log(`FAILED ${c.branch} at stage ${c.stage}`);
  for (const s of report.skipped) log(`SKIPPED ${s.branch}: ${s.reason}`);
}

// ---- add / status ----------------------------------------------------------------------------------------------------

/** `keel ship add` (REQ-SHIP-1); `keel chain` queues each branch it built with its card the same way (REQ-CHAIN-22). */
export function add(repoDir, branch, cardFile, title, bodyFile) {
  const { name } = repoInfo(repoDir);
  for (const f of [cardFile, bodyFile]) if (!existsSync(f)) throw new ShipError(`no such file: ${f}`, 2);
  parseCard(readFileSync(cardFile, 'utf8'), cardFile);
  if (!title.trim()) throw new ShipError('the PR title is empty', 2);
  const dir = queueDir(name);
  mkdirSync(dir, { recursive: true });
  const card = join(dir, `${slug(branch)}.card.md`);
  const body = join(dir, `${slug(branch)}.body.md`);
  copyFileSync(cardFile, card);
  copyFileSync(bodyFile, body);
  const file = join(dir, `${slug(branch)}.json`);
  const added = readJson(file, null)?.added ?? new Date().toISOString(); // re-adding keeps the place in the queue
  writeFileSync(file, JSON.stringify({ branch, card, body, title, added }, null, 2));
  log(`queued ${branch} for ${name}`);
  clearFailed(name, branch);
}

/**
 * Re-queuing a branch gives it a new card, which can fix a failure the old card caused (a derived card without the
 * branch's `allowEdits` fails at `locked`), so the branch is tried again at the same head (REQ-SHIP-18, 2026-11-30).
 */
function clearFailed(name, branch) {
  const file = join(stateDir(name), 'failed.json');
  const failed = readJson(file, {});
  if (!Object.hasOwn(failed, branch)) return;
  const { train } = failed[branch];
  delete failed[branch];
  writeFileSync(file, JSON.stringify(failed, null, 2));
  log(`cleared failed train ${train} for ${branch}`);
}

function status(repoDir) {
  const names = repoDir ? [repoInfo(repoDir).name] : existsSync(STATE) ? readdirSync(STATE).sort() : [];
  if (!names.length) return log('no queues');
  for (const name of names) {
    process.stdout.write(`${name}\n`);
    const q = queued(name);
    process.stdout.write(`  queue: ${q.length ? q.map((e) => e.branch).join(', ') : 'empty'}\n`);
    const lockDir = join(stateDir(name), 'lock');
    const pid = existsSync(lockDir) ? lockPid(lockDir) : null;
    const current = readJson(join(stateDir(name), 'current.json'), null);
    if (current)
      process.stdout.write(
        `  current: train ${current.train} (${current.step}) ${current.members.join(', ')}${current.pr ? ` ${current.pr}` : ''}${alive(current.pid) ? '' : ' [stale: pid gone]'}\n`,
      );
    else if (pid) process.stdout.write(`  lock: pid ${pid}${alive(pid) ? '' : ' [stale]'}\n`);
    for (const row of resultRows(name).slice(-5))
      process.stdout.write(
        `  ${row.at} train ${row.train} ${row.outcome}${row.pr ? ` ${row.pr}` : ''}${row.culprit ? ` culprit ${row.culprit} (${row.stage})` : ''}${row.members ? ` [${row.members.map(memberBranch).join(', ')}]` : ''}${row.skipped?.length ? ` skipped ${row.skipped.map((s) => s.branch).join(', ')}` : ''}\n`,
      );
  }
}

const USAGE = `usage: keel ship <repo-dir> [<branch>...]
       keel ship --red-main <repo-dir> [<branch>...]
       keel ship add <repo-dir> <branch> <card.md> <pr-title> <body.md>
       keel ship status [<repo-dir>]`;

function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help') {
    process.stdout.write(`${USAGE}\n`);
    return cmd ? 0 : 2;
  }
  if (cmd === 'add') {
    if (rest.length !== 5) throw new ShipError(USAGE, 2);
    add(...rest);
    return 0;
  }
  if (cmd === 'status') {
    status(rest[0]);
    return 0;
  }
  // REQ-SHIP-44: `--red-main` ships a train while the main nightly is red; it is a train option, anywhere after `ship`.
  const args = [cmd, ...rest];
  const [repoDir, ...named] = args.filter((a) => a !== '--red-main');
  if (!repoDir) throw new ShipError(USAGE, 2);
  return ship(repoDir, named, { redMainOk: args.includes('--red-main') });
}

/**
 * `keel ship <args>` (REQ-SHIP-24): the arguments after `ship`, as given; returns the exit status, for a train as a
 * Promise (REQ-SHIP-42), for `add` and `status` at once. A ship failure is one `ship: <message>` line on stderr with its
 * own status (2 usage, 3 busy, 130 stopped by a signal, else 1); a train held by a red main nightly exits 4 (REQ-SHIP-44);
 * any other error is thrown.
 */
export function shipCli(argv) {
  const failed = (e) => {
    if (!(e instanceof ShipError)) throw e;
    process.stderr.write(`ship: ${e.message}\n`);
    return e.code;
  };
  try {
    const status = main(argv);
    return status instanceof Promise ? status.catch(failed) : status;
  } catch (e) {
    return failed(e);
  }
}
