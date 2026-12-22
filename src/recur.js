import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readReceipt } from './gate.js';

const DAY = 86400000;
/** A class recurs when it failed this many gates of at least two cards (REQ-LED-20). */
const MIN_GATES = 3;
const MIN_CARDS = 2;
const TOP = 10;
/** The window of `keel report --recur`, and the one before it for the trend. */
export const RECUR_DAYS = 14;

/** Every receipt in `dir`; a file that is not a receipt is skipped as the gate skips it (REQ-GATE-23). */
export function readReceipts(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readReceipt(join(dir, f)))
    .filter(Boolean);
}

/**
 * The failure classes of one receipt: `<stage> <rule>` per rule of each failed stage, `<stage>` for a command stage
 * that only exited non-zero, and a review with no reviewer split by why each was out. A test stage that passed only on
 * the REQ-GATE-80 re-run is `<stage> load-flaky-retried`, passed gate or not (REQ-REPORT-9); a stage that passed only on
 * the REQ-GATE-18 retry is `<stage> flaky`, passed gate or not (REQ-REPORT-10). Each class maps to the stage it came
 * from, so the report can read that stage's load (REQ-REPORT-11).
 */
function classes(r) {
  const out = new Map();
  const add = (cls, s) => {
    if (!out.has(cls)) out.set(cls, s); // the first stage that names a class is the one whose load counts
  };
  for (const s of r.results) {
    if (s?.flakyRetry) add(`${s.name} load-flaky-retried`, s);
    if (s?.pass && s.flaky) add(`${s.name} flaky`, s);
    if (!s || s.pass || r.pass) continue;
    const rules = (s.problems ?? []).map((p) => p?.rule).filter(Boolean);
    if (!rules.length) add(s.name, s);
    for (const rule of rules) {
      const why = rule === 'review-unavailable' ? [...new Set((s.unavailable ?? []).map((u) => u.status))].sort().join('+') : '';
      add(why ? `${s.name} ${rule} ${why}` : `${s.name} ${rule}`, s);
    }
  }
  return out;
}

/** A stage's REQ-GATE-109 load reading, or null: older receipts have none, and a malformed one is left out (REQ-REPORT-11). */
function loadOf(s) {
  const l = s?.load;
  return l && Number.isFinite(l.gates) && Number.isFinite(l.idle) ? l : null;
}

/**
 * The cards one receipt counts for (REQ-LED-20): a train's member branches (REQ-GATE-97), so one branch that fails in
 * many trains and bisect steps is one card; else its card id. A `members` that names no branch counts the card id. A
 * `keel/<id>` member is the branch `keel run` builds card `<id>` on, so it counts as `<id>`, the card id of that card's
 * own run and gate receipts.
 */
function cardsOf(r) {
  const members = Array.isArray(r.members) ? r.members.filter((m) => typeof m === 'string' && m) : [];
  return members.length ? members.map((m) => /^keel\/(.+)$/.exec(m)?.[1] ?? m) : [r.card];
}

/**
 * Failure classes that recur across gates (REQ-LED-20): in the last `days`, at least 3 failed gates of at least 2
 * cards, most cards first. `before` counts the same class in the `days` before, so a prevention shows as a fall.
 */
export function recurring(receipts, { days = RECUR_DAYS, now = new Date() } = {}) {
  const end = now.getTime();
  const start = end - days * DAY;
  const tally = new Map();
  for (const r of receipts) {
    const at = Date.parse(r.at);
    if (!(at > start - days * DAY && at <= end)) continue;
    const recent = at > start;
    for (const [cls, s] of classes(r)) {
      const t = tally.get(cls) ?? { cls, gates: 0, cards: new Set(), before: 0, loads: [] };
      if (recent) {
        t.gates++;
        for (const c of cardsOf(r)) t.cards.add(c);
        const load = loadOf(s);
        if (load) t.loads.push(load);
      } else t.before++;
      tally.set(cls, t);
    }
  }
  return [...tally.values()]
    .filter((t) => t.gates >= MIN_GATES && t.cards.size >= MIN_CARDS)
    .map(({ loads, ...t }) => ({ ...t, cards: t.cards.size, ...(loads.length ? { load: meanLoad(loads) } : {}) }))
    .sort((a, b) => b.cards - a.cards || b.gates - a.gates || a.cls.localeCompare(b.cls))
    .slice(0, TOP);
}

const round = (x, places) => Math.round(x * 10 ** places) / 10 ** places;
/** The mean gates and idle share of a class's load readings, and how many there were (REQ-REPORT-11). */
function meanLoad(loads) {
  const mean = (key) => loads.reduce((a, l) => a + l[key], 0) / loads.length;
  return { gates: round(mean('gates'), 2), idle: round(mean('idle'), 3), n: loads.length };
}

export function formatRecurring(rows, days) {
  const head = `Recurring failures (last ${days} days)`;
  if (!rows.length) return `${head}: none recurred`;
  return [
    `${head}:`,
    ...rows.map(
      (c) =>
        `  ${c.cls}: ${c.gates} gates, ${c.cards} cards (previous ${days} days: ${c.before})` +
        (c.load ? `; load: ${c.load.gates} gates, ${Math.round(c.load.idle * 100)}% idle` : ''),
    ),
    'Prevent the top class at its source: file a Bug card with its Root cause and Prevention sections (cards skill) in the tool that owns it, then watch its count fall here.',
  ].join('\n');
}
