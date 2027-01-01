import { extname } from 'node:path';
import { builderText, SEVERITIES } from './config.js';
import { git, withTempWorktree } from './git.js';
import { PROSE, matchesAny } from './scan.js';
import { UsageError } from './usage.js';
import { learnLimit, nearlyUsed, recordReviewSpend, windowUse } from './window.js';
import { signInFix } from './env.js';
import { addUsage, runWorker } from './workers.js';

export const family = (tier) => tier.family ?? tier.provider;
export const label = (t) => `${t.provider}/${t.model}/${t.effort}`;

/**
 * The cross-model reviewer (REQ-GATE-21): the strongest tier whose family differs from the builder's, so a model
 * never reviews its own work (principle 2). With no builder (`keel gate` alone) it is the strongest tier.
 */
export function reviewerFor(config, builder) {
  // A last-resort provider (a small plan) reviews nothing unless lastResortReview allows it (REQ-GATE-56); with no
  // other family left, a fresh session of the strongest remaining tier reviews.
  const off = config.lastResortReview === false;
  const usable = (t) => !off || !(config.lastResort ?? []).includes(family(t));
  for (let i = config.tiers.length - 1; i >= 0; i--)
    if (usable(config.tiers[i]) && (!builder || family(config.tiers[i]) !== family(builder))) return config.tiers[i];
  if (!off) return null;
  for (let i = config.tiers.length - 1; i >= 0; i--) if (usable(config.tiers[i])) return config.tiers[i];
  return null;
}

/**
 * The reviewers to try, in order, when `reviewer` is unavailable (REQ-GATE-22): every other tier, those of another
 * family than it first (a quota or outage is per provider), each group strongest first. The receipt says a fallback
 * reviewed, since it may share the builder's family.
 */
export function fallbackReviewers(config, reviewer) {
  // A last-resort provider is no fallback for any review, approval or held-out judgement when lastResortReview is
  // off (REQ-GATE-56).
  const allowed = (t) => config.lastResortReview !== false || !(config.lastResort ?? []).includes(family(t));
  const others = [...config.tiers].reverse().filter((t) => t !== reviewer && label(t) !== label(reviewer) && allowed(t));
  const order = [...others.filter((t) => family(t) !== family(reviewer)), ...others.filter((t) => family(t) === family(reviewer))];
  return order.filter((t, i) => order.findIndex((x) => label(x) === label(t)) === i);
}

export const fallbackReviewer = (config, reviewer) => fallbackReviewers(config, reviewer)[0] ?? null;

/**
 * The fallback that reviews before `reviewer` because the reviewer's quota window is nearly used (REQ-GATE-24): the
 * first fallback whose window is not also nearly used. Null when the window has room, `reviewFallback` is off, or no
 * fallback has room; then the reviewer reviews first.
 */
export function windowFallback(config, reviewer, spendFile) {
  const low = (t) => nearlyUsed(windowUse(spendFile, family(t), config.reviewWindows));
  if (!config.reviewFallback || !low(reviewer)) return null;
  return fallbackReviewers(config, reviewer).find((t) => !low(t)) ?? null;
}

/**
 * Whether `reviewer` is on a last-resort provider (REQ-PLAN-7) and the diff from `base` to `head` is routine
 * (REQ-GATE-55): no file under `routineReview.riskPaths` and at most `routineReview.maxLines` added plus deleted lines.
 * A routine diff is reviewed by another tier first, so a small plan is spent on risky diffs.
 */
export function routineDiff(config, reviewer, repo, base, head) {
  const rr = config.routineReview;
  if (!rr || !config.lastResort.includes(family(reviewer))) return false;
  const rows = git(['diff', '--numstat', '--no-renames', base, head], repo)
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'));
  // numstat prints `-` for a binary file: its size is unknown, so it is never routine.
  if (rows.some(([added, deleted]) => added === '-' || deleted === '-')) return false;
  const lines = rows.reduce((n, [added, deleted]) => n + Number(added) + Number(deleted), 0);
  const risky = rows.some(([, , path]) => rr.riskPaths.some((p) => path.toLowerCase().includes(p.toLowerCase())));
  return !risky && lines <= rr.maxLines;
}

/**
 * Who wrote a change that `keel gate` checks alone (REQ-CLI-9): `--author`, else `KEEL_AUTHOR`, else `claude` inside
 * Claude Code (it sets CLAUDECODE=1), else unknown (null).
 */
export function authorFamily(flag, env) {
  const given = flag ?? (env.KEEL_AUTHOR || undefined); // an empty KEEL_AUTHOR is unset, never "unknown"
  if (given === undefined) return env.CLAUDECODE === '1' ? 'claude' : null;
  if (!/^[a-z][a-z0-9-]*$/.test(given))
    throw new UsageError(`author ${JSON.stringify(given)} must be a model family such as claude or codex`);
  return given;
}

const MAX_DIFF_CHARS = 80000;
const FINDING = /^_{0,2}FINDING_{0,2}:?\s+_{0,2}(critical|high|medium|low|info)_{0,2}:?\s+(.+)$/i;
const AT = /^:(\d+)(?:[-–:]\d+)?:?\s+(.+)$/; // `:N`, `:N-M` or `:N:C`, then the text

/**
 * The findings in a review answer (REQ-GATE-21). A reviewer may write a line as a list item, with emphasis, with the
 * path in backticks, or with a line range or column; the path is matched against the changed paths, longest first, so a
 * path with a space parses. A well-formed finding on an unchanged file is dropped, as before. A `FINDING` line that
 * still does not parse is returned as `{ unparsed: <line> }`; the stage keeps it in the receipt and its line, never
 * blocking, so no finding is lost unseen.
 */
export function parseFindings(text, changed) {
  const paths = [...new Set(changed)].sort((a, b) => b.length - a.length);
  const findings = [];
  for (const raw of text.split('\n')) {
    const l = raw
      .replace(/`/g, '')
      .replace(/\*\*/g, '') // never `__`: paths such as pkg/__init__.py and src/__tests__/ hold it
      .replace(/^\s*(?:[-*+•>]\s+|\d+[.)]\s+)*/, '')
      .trim();
    if (!/^_{0,2}FINDING(?![a-z])/i.test(l)) continue;
    const m = FINDING.exec(l);
    const severity = m?.[1].toLowerCase();
    const rest = m?.[2] ?? '';
    const path = paths.find((p) => rest.startsWith(p) && AT.test(rest.slice(p.length)));
    if (path) {
      const [, line, said] = AT.exec(rest.slice(path.length));
      findings.push({ severity, path, line: Number(line), text: said.trim() });
    } else if (!(m && /^\S+:\d+/.test(rest)) && /^_{0,2}FINDING/.test(l)) findings.push({ unparsed: l });
  }
  return findings;
}
const VERDICT = /^VERDICT:\s*(pass|block)\s*$/im;

/**
 * Whether `value` fits `schema`, for the subset of JSON Schema Keel sends with `--json-schema` (REQ-GATE-85): `type`
 * object, array, string or integer, `enum`, `properties`, `required`, `items`, `minLength`, `minimum`. Keel checks the
 * answer itself, so a reply the CLI let through off-schema is still no answer.
 */
function fits(schema, value) {
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      if (!(schema.required ?? []).every((k) => Object.hasOwn(value, k))) return false;
      return Object.entries(schema.properties ?? {}).every(([k, s]) => !Object.hasOwn(value, k) || fits(s, value[k]));
    case 'array':
      return Array.isArray(value) && (!schema.items || value.every((v) => fits(schema.items, v)));
    case 'string':
      return typeof value === 'string' && value.trim().length >= (schema.minLength ?? 0);
    case 'integer':
      return Number.isInteger(value) && value >= (schema.minimum ?? -Infinity);
    default:
      throw new Error(`fits: schema type ${JSON.stringify(schema.type)} is not supported`);
  }
}

/** The review answer a Claude reviewer gives in `structured_output` (REQ-GATE-84), the same fields as a FINDING line. */
const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
          path: { type: 'string', minLength: 1, description: 'a path from the diff' },
          line: { type: 'integer', minimum: 0 },
          text: { type: 'string', minLength: 1, description: 'what is wrong and why' },
        },
        required: ['severity', 'path', 'line', 'text'],
      },
    },
    verdict: { type: 'string', enum: ['pass', 'block'] },
  },
  required: ['findings', 'verdict'],
};

/** A one-word answer with its reason (REQ-GATE-84): `pattern` reads a text reply, `schema` a Claude reply. */
const answerForm = (pattern, words) => ({
  pattern,
  words,
  schema: {
    type: 'object',
    properties: {
      word: { type: 'string', enum: words },
      reason: { type: 'string', minLength: 1, description: `the reason that follows ${words.join(' or ')}` },
    },
    required: ['word', 'reason'],
  },
});

/** Whether a tier answers through `--json-schema` (REQ-GATE-84, REQ-GATE-86): Claude does; Codex and exec answer in text. */
const structured = (tier) => tier.provider === 'claude';

/**
 * The sentence that asks for a `form` answer, `reasons` giving what follows each word (REQ-GATE-84): one text line, or
 * for a Claude tier (`json`) the `word` and `reason` fields of its --json-schema.
 */
const askFor = (form, reasons, json) => {
  const [yes, no] = form.words;
  return json
    ? `Set word to ${yes}, with reason ${reasons[0]}, or to ${no}, with reason ${reasons[1]}.`
    : `Answer with exactly one line: ${yes}: ${reasons[0]} or ${no}: ${reasons[1]}.`;
};

const clip = (diff) =>
  diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n…(truncated; read the files in this checkout)` : diff;

/**
 * A re-gate (REQ-GATE-23) shows the previous findings, low and info notes included, and the change since that review,
 * and keeps medium or higher for those: without it each round re-read the whole diff and blocked on new findings in
 * unchanged text, so fixes never converged (BUI-1147). The notes are listed so one a worker left unfixed is reported
 * again, not dropped when the new receipt replaces the old (BUI-1425). Other defects are still reported, at low, and
 * become follow-ups (REQ-RUN-27).
 */
const previousSection = (previous) =>
  previous
    ? [
        '',
        `# Previous review (at ${previous.head.slice(0, 12)})`,
        ...previous.findings.map((f) => `- ${f.severity} ${f.path}:${f.line} ${f.text}`),
        '',
        '# Change since the previous review',
        clip(previous.delta),
      ]
    : [];

// How a reviewer writes its answer: text lines, or the `--json-schema` fields for a Claude reviewer (REQ-GATE-84).
const ANSWER = {
  text: {
    finding: 'One line per defect: FINDING <critical|high|medium|low> <path>:<line> <what is wrong and why>. Use a path from the diff.',
    info: '`FINDING info <path>:<line> <text>`',
    verdict: 'End with exactly one line: VERDICT: pass or VERDICT: block.',
  },
  structured: {
    finding:
      'Report each defect as one finding: severity (critical, high, medium or low), path (a path from the diff), line, and text (what is wrong and why).',
    info: 'a finding at severity info',
    verdict: 'Set verdict to pass or block.',
  },
};

const reviewPrompt = (card, diff, previous, form = ANSWER.text) =>
  [
    'You review a change another model made in this git checkout. Do not edit files.',
    'Report only real defects: behavior that contradicts the card, a bug, a security hole, or broken existing behavior. No style notes.',
    form.finding,
    ...(previous
      ? [
          `This change was reviewed before; the findings and the change since then are below. Use medium or higher only for a previous finding that is not fixed, or a defect in the change since the previous review. Report any other defect at low. Report again, at its own severity, any previous finding that is not fixed; a previous info note that is not fixed is ${form.info}, which never blocks.`,
        ]
      : []),
    form.verdict,
    '',
    '# Card',
    builderText(card),
    ...previousSection(previous),
    '',
    '# Diff',
    clip(diff),
  ].join('\n');

/**
 * Review stage (REQ-GATE-21). Code still decides: only findings at `reviewBlock` or above that cite a changed file block,
 * so an invented citation cannot fail a change (precision first). A reviewer with no verdict fails closed.
 * A reviewer whose quota window is nearly used gives way to the fallback before the quota runs out (REQ-GATE-24).
 */
export function reviewStage({ repo, base, head, card, config, changed, reviewer, previous = null, spendFile = null, checkout = null }) {
  if (!config.review) return null;
  if (!reviewer) return { name: 'review', pass: false, problems: [{ rule: 'no-cross-reviewer' }] };
  const chain = config.reviewFallback ? fallbackReviewers(config, reviewer) : [];
  // A reviewer whose window is nearly used goes after the first fallback whose window is not (REQ-GATE-24).
  // A routine diff goes to the strongest tier off the last-resort providers first (REQ-GATE-55).
  const routine =
    config.reviewFallback && routineDiff(config, reviewer, repo, base, head)
      ? chain.find((t) => !config.lastResort.includes(family(t)))
      : null;
  const alt = routine ?? windowFallback(config, reviewer, spendFile);
  const order = alt ? [alt, reviewer, ...chain.filter((t) => t !== alt)] : [reviewer, ...chain];
  let spent = { cost: null, usage: null };
  let unknown = false; // a reviewer spent tokens at no known price (REQ-LED-12)
  // The priced part still counts toward the card budget (REQ-RUN-22); `unpriced` says the sum is a lower bound.
  const total = () => ({ ...spent, ...(unknown ? { unpriced: true } : {}) });
  let outage = null;
  let primary = null; // the reviewer's own unavailable result, returned when no one answers
  const tried = [];
  const unavailable = []; // why each reviewer gave no verdict, in the order tried (REQ-GATE-26)
  // A provider outage must not stop the loop (REQ-GATE-22): try each in turn until one gives a verdict.
  for (const t of order) {
    const r = reviewWith({ repo, base, head, card, config, changed, reviewer: t, previous, spendFile, checkout });
    // Every reviewer that ran spent tokens; the card's budget counts them all (REQ-GATE-21).
    spent = { cost: addCost(spent.cost, r.cost), usage: addUsage(spent.usage, r.usage) };
    unknown ||= unpriced(r);
    const down = r.problems.find((p) => p.rule === 'review-unavailable');
    if (down) {
      if (t === reviewer) [outage, primary] = [down, r];
      else tried.push(r.reviewer);
      unavailable.push(reason(r, down, t));
      if (down.status === 'quota') learnLimit(spendFile, family(t)); // the next gate switches early (REQ-GATE-27)
      continue;
    }
    const why = unavailable.length ? { unavailable } : {};
    if (t === reviewer) return { ...r, ...total(), ...why };
    const status = outage ? (outage.status === 'ok' ? 'no verdict' : outage.status) : routine ? 'routine diff' : 'window nearly used';
    return { ...r, ...total(), ...why, fallback: { from: label(reviewer), status, ...(tried.length ? { tried } : {}) } };
  }
  return { ...primary, ...total(), unavailable, ...(tried.length ? { tried } : {}) };
}

const RETRY = [/try again at (\d{1,2}:\d{2}\s*(?:AM|PM)?)/i, /resets?(?: at)? (\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?: \([^)]+\))?)/i];

/** The reset time a provider's limit message names, as written (REQ-GATE-26), or null. */
export function retryAt(output) {
  for (const re of RETRY) {
    const m = re.exec(output ?? '');
    if (m) return m[1].trim();
  }
  return null;
}

/** One reviewer that gave no verdict, for the stage line and the keel/gate description (REQ-GATE-26). */
export const outLine = (u) => `${u.reviewer} ${u.status}${u.retryAt ? ` (retry ${u.retryAt})` : ''}`;

function reason(r, down, tier) {
  const at = retryAt(r.output);
  return {
    reviewer: r.reviewer,
    family: family(tier),
    status: down.status === 'ok' ? 'no verdict' : down.status,
    ...(at ? { retryAt: at } : {}),
    output: (r.output ?? '').slice(-500),
  };
}

/**
 * One IMPROVE line per reviewer that was out because it cannot sign in (REQ-GATE-53). Waiting never fixes this, and
 * each such reviewer is a fallback lost (REQ-GATE-22): on 2026-10-21 a gate waited about 2 h for a Codex reset while
 * every Claude fallback failed `auth` over SSH.
 */
export function signInFixes(unavailable = []) {
  const lines = unavailable
    .filter((u) => u.status === 'auth')
    .map((u) => `IMPROVE: reviewer ${u.reviewer} cannot sign in, so a fallback is lost; ${signInFix(u.family)}`);
  return [...new Set(lines)];
}

/** A reviewer that ran at no known cost (no price, or no usage to price): the summed cost is then a lower bound (REQ-LED-12, -13). */
const unpriced = (w) => typeof w.cost !== 'number';
const addCost = (a, b) => (typeof a === 'number' || typeof b === 'number' ? (a ?? 0) + (b ?? 0) : null);

/**
 * Whether the change from `from` to `to` touches only prose files and at most `maxLines` added plus deleted lines
 * (REQ-GATE-25). Binary files and renames never count as small doc changes.
 */
function smallDocChange(repo, from, to, maxLines) {
  const rows = git(['diff', '--numstat', '--no-renames', from, to], repo)
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'));
  const lines = rows.reduce((n, [added, deleted]) => n + Number(added) + Number(deleted), 0);
  return rows.length > 0 && rows.every(([, , path]) => PROSE.has(extname(path))) && lines <= maxLines;
}

/** A fresh checkout of ref for one call of fn, unless the gate passes its shared head checkout (REQ-GATE-57). */
const scratch = (repo, ref, checkout) => checkout ?? ((fn) => withTempWorktree(repo, ref, fn));

function reviewWith({ repo, base, head, card, config, changed, reviewer, previous, spendFile, checkout }) {
  const diff = git(['diff', '--text', '--no-textconv', base, head], repo);
  const light = config.lightReview;
  // A re-gate of a small doc fix needs less thought than the first read of the change (REQ-GATE-25).
  const effort =
    light && previous && light.effort !== reviewer.effort && smallDocChange(repo, previous.head, head, light.maxLines)
      ? light.effort
      : null;
  return scratch(
    repo,
    head,
    checkout,
  )((dir) => {
    // A Claude reviewer answers through --json-schema, read from structured_output only (REQ-GATE-84, REQ-GATE-85).
    const json = structured(reviewer);
    const prompt = reviewPrompt(card, diff, previous, json ? ANSWER.structured : ANSWER.text);
    const w = runWorker(effort ? { ...reviewer, effort } : reviewer, prompt, dir, config, null, json ? REVIEW_SCHEMA : null);
    recordReviewSpend(spendFile, family(reviewer), w.usage); // The window is shared by every session (REQ-GATE-24).
    const meta = { reviewer: label(reviewer), ...(effort ? { effort } : {}), cost: w.cost, usage: w.usage };
    const answered = w.status === 'ok' && (json ? fits(REVIEW_SCHEMA, w.structured) : VERDICT.test(w.text));
    if (!answered)
      return {
        name: 'review',
        pass: false,
        problems: [{ rule: 'review-unavailable', status: w.status }],
        output: w.output.slice(-2000),
        ...meta,
      };
    const paths = changed.map((f) => f.path);
    // As in the text path, a finding on an unchanged file is dropped (REQ-GATE-21).
    const findings = json
      ? w.structured.findings
          .filter((f) => paths.includes(f.path))
          .map((f) => ({ severity: f.severity, path: f.path, line: f.line, text: f.text.trim() }))
      : parseFindings(w.text, paths);
    // An info finding never blocks, whatever reviewBlock is (REQ-GATE-41).
    const blocks = (f) => SEVERITIES.includes(f.severity) && SEVERITIES.indexOf(f.severity) <= SEVERITIES.indexOf(config.reviewBlock);
    const unparsed = findings.filter((f) => f.unparsed).map((f) => f.unparsed);
    const parsed = findings.filter((f) => !f.unparsed);
    const blocking = parsed.filter(blocks);
    return {
      name: 'review',
      pass: blocking.length === 0,
      problems: blocking.map((f) => ({ rule: 'review-finding', ...f })),
      notes: parsed.filter((f) => !blocks(f)),
      ...(unparsed.length ? { unparsed } : {}),
      ...meta,
    };
  });
}

const APPROVAL = answerForm(/^(APPROVE|DENY):\s*(.+)$/m, ['APPROVE', 'DENY']);

/** The `{ word, reason }` a tier answered in `form` (REQ-GATE-84..86), or null: Claude from structured_output only. */
function answerOf(t, w, form) {
  if (w.status !== 'ok') return null;
  if (structured(t)) return fits(form.schema, w.structured) ? { word: w.structured.word, reason: w.structured.reason.trim() } : null;
  const m = form.pattern.exec(w.text);
  return m ? { word: m[1], reason: m[2].trim() } : null;
}

/**
 * Ask `tiers` in turn, in a scratch checkout of `ref` (whatever they write never reaches the build), until one answers
 * in `form`: `APPROVE: …` or `DENY: …` (REQ-RUN-30, REQ-GATE-44), or `DEFECT: …` or `VALID: …` (REQ-RUN-46), as a
 * text line, or for a Claude tier as `{ word, reason }` through --json-schema (REQ-GATE-84). `prompt(json)` builds the
 * prompt for one tier, so a Claude tier is asked for the schema fields and others for the line. Returns { answer: { word,
 * approved, by, reason } | null, missed, spent: { cost, usage, unpriced? } }: how each tier that gave no answer ended
 * (REQ-GATE-44), and what every tier that ran spent (REQ-LED-13).
 */
function askApproval({ tiers, prompt, repo, ref, config, form = APPROVAL, checkout = null }) {
  let cost = null;
  let usage = null;
  let unknown = false;
  const missed = [];
  return scratch(
    repo,
    ref,
    checkout,
  )((dir) => {
    let answer = null;
    for (const t of tiers) {
      const w = runWorker(t, prompt(structured(t)), dir, config, null, structured(t) ? form.schema : null);
      cost = addCost(cost, w.cost);
      usage = addUsage(usage, w.usage);
      unknown ||= unpriced(w);
      const a = answerOf(t, w, form);
      if (a) {
        answer = { word: a.word, approved: a.word === 'APPROVE', by: label(t), reason: a.reason };
        break;
      }
      const at = retryAt(w.output);
      // A Claude tier that ran but gave no valid structured_output (REQ-GATE-85) is named as such in `why`.
      const offSchema = w.status === 'ok' && structured(t) ? { structured: true } : {};
      missed.push({
        reviewer: label(t),
        family: family(t),
        status: w.status,
        ...offSchema,
        ...(at ? { retryAt: at } : {}),
        output: w.output,
      });
    }
    return { answer, missed, spent: { cost, usage, ...(unknown ? { unpriced: true } : {}) } };
  });
}

/**
 * How each asked tier ended when none answered (REQ-GATE-44): `<tier>: <status> (<first 200 chars of its output>)` for
 * a failed worker, `<tier>: no <words> line` for one that ran and answered off-format, `<tier>: no valid
 * structured_output` for a Claude tier that did (REQ-GATE-85). On 2026-10-21 three gates said only "gave no APPROVE or
 * DENY line" while `codex exec` was out of quota.
 */
function missedLine(missed, words) {
  return missed
    .map((m) => {
      if (m.status === 'ok') return m.structured ? `${m.reviewer}: no valid structured_output` : `${m.reviewer}: no ${words} line`;
      const failure = m.output.replace(/\s+/g, ' ').trim().slice(0, 200);
      return `${m.reviewer}: ${m.status}${failure ? ` (${failure})` : ''}`;
    })
    .join('; ');
}

/** Every asked tier was out of quota or could not sign in, so the question was never judged (REQ-GATE-44, REQ-CLI-10). */
const allOut = (missed) => missed.length > 0 && missed.every((m) => m.status === 'quota' || m.status === 'auth');

/**
 * Ask the other family whether a builder may edit the existing files it asked for (REQ-RUN-30, REQ-RUN-104). The tiers are tried
 * like reviewers (REQ-GATE-22): the cross-family reviewer first, then the fallbacks. Returns { approved, by, reason, cost, usage, unpriced? }
 * from the first that answers APPROVE or DENY, or null when none does.
 */
export function approveEdits({ config, builder, card, request, paths, cwd }) {
  const widens = paths.some((p) => !matchesAny(p, config.testGlobs));
  const first = reviewerFor(config, builder);
  if (!first) return null;
  const prompt = (json) =>
    [
      'A builder working on the card below asks to edit existing test files that Keel locks. Do not edit files.',
      "Approve only if the card's requirements make what a test currently asserts wrong, so the test must change with the fix.",
      'Deny a request that would weaken, skip, or delete a check to make a failing test pass, or that the card does not need.',
      ...(widens
        ? [
            "Some files below are not tests: they are outside the card's paths. Approve such a file only if a requirement of the card cannot be met without changing it, and read the code to check that claim. Deny it when the card can be met inside its paths, or when the change is other work.",
          ]
        : []),
      askFor(APPROVAL, ['<the requirement that makes the test wrong>', '<why>'], json),
      '',
      '# Card',
      builderText(card),
      '',
      '# Files',
      ...paths,
      '',
      "# The builder's reason",
      request,
    ].join('\n');
  const tiers = [first, ...(config.reviewFallback ? fallbackReviewers(config, first) : [])];
  const { answer, spent } = askApproval({ tiers, prompt, repo: cwd, ref: 'HEAD', config });
  return answer ? { approved: answer.approved, by: answer.by, reason: answer.reason, ...spent } : null;
}

const HELD_OUT_VERDICT = answerForm(/^(DEFECT|VALID):\s*(.+)$/m, ['DEFECT', 'VALID']);

/**
 * Ask the other family whether held-out tests that failed the same way on two builds are defective (REQ-RUN-46): the
 * cross-family reviewer first, then the fallbacks (REQ-GATE-22), in a scratch checkout of `head`. `files` are the
 * held-out tests as { path, text }; `output` is their private output on head. A tier whose provider is over its plan
 * reserve (`reserved`, provider → window, REQ-PLAN-3) is not asked, nor the builder's own tier: with the other family
 * out, a fresh session of another tier of the builder's family judges (REQ-RUN-46a). Returns { answer: { defect, by,
 * reason, fallback? } | null, why?, cost, usage, unpriced? }; `fallback` names the first choice and why it did not
 * answer, the spend counts whether or not a tier answered (REQ-LED-13), and `why` names each tier's outcome when none
 * did (REQ-GATE-44, REQ-RUN-46b).
 */
export function judgeHeldOut({ config, builder, card, files, output, cwd, head, reserved = new Map() }) {
  const first = reviewerFor(config, builder);
  if (!first) return { answer: null, why: 'no verdict: no tier of another family than the builder', cost: null, usage: null };
  const prompt = (json) =>
    [
      'Held-out acceptance tests, written by another model from the card below, failed on two builds of the card in a row with the same failing test. The builder never sees these tests. This checkout is the latest build. Do not edit files.',
      'Decide whether the tests are defective, so that no correct implementation of the card could pass them: they assert what the card does not require or contradict it, depend on names or structure the card does not give, contradict themselves, or wait for a state that never occurs.',
      'Otherwise they are valid and the build does not meet the card.',
      askFor(HELD_OUT_VERDICT, ['<why>', '<why>'], json),
      '',
      '# Card',
      builderText(card),
      '',
      '# Held-out tests',
      clip(files.map((f) => `## ${f.path}\n${f.text}`).join('\n\n')),
      '',
      '# Held-out output on this build',
      output,
    ].join('\n');
  const chain = [first, ...(config.reviewFallback ? fallbackReviewers(config, first) : [])];
  const window = (t) => reserved.get(t.provider) ?? reserved.get(family(t));
  // Not asked: the builder's own tier judging its own failure, and a provider kept for its plan reserve (REQ-RUN-46a).
  const skipped = chain
    .filter((t) => label(t) === label(builder) || window(t) !== undefined)
    .map((t) =>
      label(t) === label(builder)
        ? { reviewer: label(t), status: 'builder tier', output: '' }
        : { reviewer: label(t), status: 'reserved', output: `${family(t)} plan window ${window(t)}` },
    );
  const tiers = chain.filter((t) => !skipped.some((s) => s.reviewer === label(t)));
  const asked = tiers.length
    ? askApproval({ tiers, prompt, repo: cwd, ref: head, config, form: HELD_OUT_VERDICT })
    : { answer: null, missed: [], spent: { cost: null, usage: null } };
  const { answer, spent } = asked;
  const at = (m) => chain.findIndex((t) => label(t) === m.reviewer);
  const missed = [...skipped, ...asked.missed].sort((a, b) => at(a) - at(b)); // in the order of the chain
  if (answer) {
    const out = missed.find((m) => m.reviewer === label(first));
    // A first choice that ran but answered off-format gave no verdict, as in review (REQ-GATE-22).
    const status = !out || out.status === 'ok' ? 'no verdict' : out.status;
    const fallback = answer.by === label(first) ? {} : { fallback: { from: label(first), status } };
    return { answer: { defect: answer.word === 'DEFECT', by: answer.by, reason: answer.reason, ...fallback }, ...spent };
  }
  return { answer: null, why: `no verdict: ${missedLine(missed, 'DEFECT or VALID')}`, ...spent };
}

/**
 * The cross-family verdict on edits to existing test files (REQ-GATE-44): the reviewer, then only fallbacks of its own
 * family, since an answer from the builder's family is not independent. They read the test diff and the card and answer
 * APPROVE (the edited tests check at least as much) or DENY (the edit weakens them). The stage records the answer and
 * the spend; with no answer, or a denial, the files stay locked.
 */
export function testEditStage({ repo, from, head, card, config, reviewer, files, checkout = null }) {
  const result = (pass, why, extra = {}, problem = { rule: 'existing-test-changed' }) => ({
    name: 'test-edits',
    pass,
    files,
    problems: pass ? [] : files.map((path) => ({ ...problem, path, why })),
    ...extra,
  });
  if (!reviewer) return result(false, 'no cross-family reviewer to approve the edit');
  const testDiff = clip(git(['diff', '--text', '--no-textconv', from, head, '--', ...files], repo));
  const prompt = (json) =>
    [
      'Another model changed existing test files that Keel locks, while building the card below. Do not edit files.',
      'Decide whether the test diff weakens what the tests check: an assertion removed or loosened, a narrower input, an expected value changed to fit wrong behavior, or a case skipped, deleted, or made unreachable.',
      "A test may change an expected value only where the card's requirements make the old value wrong.",
      askFor(APPROVAL, ['<why the edited tests check at least as much as before>', '<what the edit weakens>'], json),
      '',
      '# Card',
      builderText(card),
      '',
      '# Test diff',
      testDiff,
    ].join('\n');
  const tiers = [
    reviewer,
    ...(config.reviewFallback ? fallbackReviewers(config, reviewer).filter((t) => family(t) === family(reviewer)) : []),
  ];
  const { answer, missed, spent } = askApproval({ tiers, prompt, repo, ref: head, config, checkout });
  // The tier that answered, else the first one asked, names the spend when no regular review runs (REQ-LED-13).
  spent.reviewer = answer?.by ?? label(reviewer);
  if (!answer) {
    const why = `no approval: ${missedLine(missed, 'APPROVE or DENY')}`;
    // An approver that is out is not a denial: the edit was not judged, so the status is `error` (REQ-CLI-10).
    if (allOut(missed)) {
      const unavailable = missed.map((m) => ({ ...m, output: m.output.slice(-500) }));
      return result(false, why, { ...spent, unavailable }, { rule: 'review-unavailable', status: missed[0].status });
    }
    return result(false, why, spent);
  }
  const approval = { approved: answer.approved, by: answer.by, reason: answer.reason };
  // The approvers out before the one that answered, so a lost sign-in is named as in review (REQ-GATE-53, REQ-GATE-89).
  const out = missed.length ? { unavailable: missed.map((m) => ({ ...m, output: m.output.slice(-500) })) } : {};
  return answer.approved
    ? result(true, null, { approval, ...spent, ...out })
    : result(false, `denied by ${answer.by}: ${answer.reason}`, { approval, ...spent, ...out });
}
