import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join, resolve, posix } from 'node:path';
import { CardError, DEFAULTS, preventionSection, readCard, recurClass } from './config.js';
import { exec, git, mainWorktree, mergedCommit, revParse, showFile } from './git.js';
import { stateDir } from './ledger.js';
import { WORKFLOW, gateCommands, runnerFiles } from './gate.js';
import { fold, locksAny, matchesAny } from './scan.js';
import { GLOB_CHAR, cardFromIssue, exactPaths, markedNew, prerequisiteWaits } from './linear.js';
import { LinearKeyError } from './linear-http.js';
import { networkFailure } from './network.js';
import { UsageError } from './usage.js';

/** An argument that looks like a Linear issue ID (REQ-CLI-8, REQ-CARD-7). */
export const ISSUE_ID = /^[A-Z]+-[0-9]+$/;

/**
 * The card's exactly named paths that are not in `base`, that its text does not mark new (REQ-LINEAR-44), and that its
 * `allowEdits` does not list (REQ-CARD-14: a new locked file, such as a new workflow, is authorized there): a dependency
 * not merged yet, a card for another repo, or a file that does not exist yet would stop the build for a human.
 * `keel poll` and `keel check-card` both call this one function, so they judge a card alike (REQ-CARD-10).
 */
export function missingOnBase(repo, base, card) {
  const wanted = exactPaths(card).filter((p) => !markedNew(card, p) && !matchesAny(p, card.allowEdits ?? []));
  if (!wanted.length) return { missing: [] };
  const sha = revParse(base, repo);
  return { sha, missing: wanted.filter((p) => exec('git', ['cat-file', '-e', `${sha}:${p}`], repo).status !== 0) };
}

/** Generated traceability files a test keeps in step with the test files (REQ-CARD-11). */
const TRACEABILITY = ['docs/traceability.json', 'docs/TRACEABILITY.md'];

/**
 * The traceability files on `base` that a bug or feature card's `paths` and `allowEdits` do not cover (REQ-CARD-11): the
 * build adds a test, the repo's traceability test then fails until the file is regenerated, and the build stops as
 * blocked (retire-runway BUI-1939, 2026-11-16).
 */
export function uncoveredTraceability(repo, sha, card) {
  // An empty paths turns the gate's scope check off (src/gate.js), so the card can already edit the file.
  if (!['bug', 'feature'].includes(card.kind) || !card.paths.length) return [];
  const scope = [...card.paths, ...(card.allowEdits ?? [])];
  return TRACEABILITY.filter((p) => exec('git', ['cat-file', '-e', `${sha}:${p}`], repo).status === 0 && !matchesAny(p, scope));
}

/**
 * The test files a bug or feature card names in `paths` when none of its scope can take a new test (REQ-CARD-12): every
 * named test file is on base and locked (the repo lacks `testFilesCommand` or turns `approveAllowEdits` off, so the gate
 * cannot prove an edit of it, REQ-GATE-44), no `paths` item is marked new or a glob, and no `allowEdits` item is a test. The build then writes its regression test, finds no place for it, and stops as blocked (jobrecon
 * BUI-1942, 2026-11-16). Empty when the card names no test file, or can add one.
 */
export function lockedTestsOnly(repo, sha, card) {
  if (!['bug', 'feature'].includes(card.kind) || !card.paths.length) return [];
  const pick = basePolicy(repo, sha);
  // The gate can prove an edit of an existing test there (REQ-GATE-44), so an existing test file is a home.
  if (pick('approveAllowEdits') && pick('testFilesCommand')) return [];
  const testGlobs = pick('testGlobs');
  const named = exactPaths(card).filter((p) => matchesAny(p, testGlobs));
  if (!named.length) return [];
  const home =
    card.paths.some((p) => GLOB_CHAR.test(p) || p.endsWith('/')) ||
    named.some((p) => markedNew(card, p)) ||
    (card.allowEdits ?? []).some((p) => matchesAny(p, testGlobs));
  return home ? [] : named.filter((p) => exec('git', ['cat-file', '-e', `${sha}:${p}`], repo).status === 0);
}

const REQ_ID = /REQ-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g;
/** A requirement a card defines (REQ-CARD-24): an ID that starts a list item of its `## Requirements`. */
const DEFINED = /^[ \t]*[-*][ \t]+(?:\*\*)?(REQ-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)(?![\w-])/gm;
/** A test title a card's `## Acceptance` names (REQ-CARD-24): a code span that starts with an ID, a space, and words. */
const TITLE = /`(REQ-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*) [^`]+`/g;
/** The text of the card's `## <name>` sections (REQ-CARD-24): context, root cause, and quotes are left out. */
const sectionText = (text, name) =>
  [...text.matchAll(new RegExp(`^## ${name}\\b[^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'gm'))].map((m) => m[1]).join('\n');
/** The IDs a card gives its requirements and tests (REQ-CARD-24); a reference elsewhere in the card is not one. */
const cardIds = (text) => [
  ...new Set([
    ...[...sectionText(text, 'Requirements').matchAll(DEFINED)].map((m) => m[1]),
    ...[...sectionText(text, 'Acceptance').matchAll(TITLE)].map((m) => m[1]),
  ]),
];
/** A requirement a card's `## Requirements` defines (REQ-CARD-25): a list item that starts `REQ-<AREA>-<n>:`. */
const NUMBERED = /^[ \t]*[-*][ \t]+(?:\*\*)?(REQ-[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-\d+)(?:\*\*)?:/gm;
/** The repo's requirement files, where `**REQ-<AREA>-<n>**` defines a requirement (REQ-CARD-25). */
const REQUIREMENT_FILES = ['docs/DESIGN.md', 'REQUIREMENTS.md'];

/**
 * The requirement IDs the card's `## Requirements` defines that base `sha` already defines in a requirement file
 * (REQ-CARD-25): the build would give an existing requirement a second meaning, unless the card changes it.
 */
export function definedOnBase(repo, sha, card) {
  const ids = [...new Set([...sectionText(card.text ?? '', 'Requirements').matchAll(NUMBERED)].map((m) => m[1]))];
  if (!ids.length) return [];
  const defined = new Set(
    REQUIREMENT_FILES.flatMap((f) =>
      [...(showFile(sha, f, repo) ?? '').matchAll(/\*\*(REQ-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\*\*/g)].map((m) => m[1]),
    ),
  );
  return ids.filter((id) => defined.has(id));
}

/** `REQ-SETUP-12` → `<WORD>-<n>`: each part after `REQ` a capital word, a number, or something else. */
const idShape = (id) =>
  id
    .split('-')
    .slice(1)
    .map((s) => (/^\d+$/.test(s) ? '<n>' : /^[A-Z][A-Z0-9]*$/.test(s) ? '<WORD>' : '<other>'))
    .join('-');

/**
 * The requirement-ID problems of a card (REQ-CARD-24). Requirements are the IDs that tracked `.md` files define as list
 * items; the card's file is the one that defines the most IDs of the card's areas (`REQ-<AREA>-…`), else the only file
 * that defines any. `shape` lists the card's IDs whose shape no ID that file defines has, when they all have one shape;
 * `unlisted` the card's IDs the file does not define, when the card's paths and allowEdits do not cover it; `enforced`
 * names a test file at `sha` that reads the file by its path, so the build cannot pass without listing them. Null when
 * no file applies.
 */
export function requirementIds(repo, sha, card) {
  const grep = exec(
    'git',
    ['grep', '-o', '-E', '^[[:space:]]*[-*][[:space:]]+([*][*])?REQ-[A-Za-z0-9]+(-[A-Za-z0-9]+)*', sha, '--', '*.md'],
    repo,
  );
  if (grep.status === 1) return null; // no tracked .md defines a requirement ID
  if (grep.status !== 0) throw new Error(`check-card: git grep failed: ${grep.stderr.trim()}`);
  const byFile = new Map();
  for (const line of grep.stdout.trim().split('\n')) {
    const rest = line.slice(sha.length + 1);
    const at = rest.indexOf(':');
    const id = rest.slice(at + 1).match(REQ_ID)[0];
    byFile.set(rest.slice(0, at), [...(byFile.get(rest.slice(0, at)) ?? []), id]);
  }
  const ids = cardIds(card.text ?? '');
  if (!ids.length) return null;
  const area = (id) => id.split('-')[1];
  const areas = new Set(ids.map(area));
  const [best] = [...byFile]
    .map(([f, defined]) => [f, defined.filter((id) => areas.has(area(id))).length])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const file = best?.[0] ?? (byFile.size === 1 ? [...byFile.keys()][0] : null);
  if (!file) return null;
  const listed = new Set(byFile.get(file));
  const shapes = new Set([...listed].map(idShape));
  const shape = shapes.size === 1 ? ids.filter((id) => !shapes.has(idShape(id))) : [];
  // A card with no paths has no scope stage, so it may already edit the file (REQ-GATE-50).
  const covered = !card.paths.length || matchesAny(file, [...card.paths, ...(card.allowEdits ?? [])]);
  const unlisted = covered ? [] : ids.filter((id) => !listed.has(id) && !shape.includes(id));
  const specs = basePolicy(repo, sha)('testGlobs').map((g) => `:(glob)${g}`);
  const readers = unlisted.length ? exec('git', ['grep', '-l', '-F', file, sha, '--', ...specs], repo) : null;
  if (readers && readers.status > 1) throw new Error(`check-card: git grep failed: ${readers.stderr.trim()}`);
  // A file named for tracing is the likeliest reader to name; any reader enforces the list.
  const found =
    readers?.status === 0
      ? readers.stdout
          .trim()
          .split('\n')
          .map((l) => l.slice(sha.length + 1))
      : [];
  const enforced = found.find((p) => /trace/i.test(basename(p))) ?? found[0] ?? null;
  return { file, example: [...listed][0], shape, unlisted, enforced };
}

/**
 * Whether a bug or feature card's every `paths` item, glob or exact, is a test file (`testGlobs` at base) (REQ-CARD-12):
 * its fix is then in the tests, overlaying them on base carries the fix, and no red proof can fail (keel
 * BUI-2637, machine-setup BUI-2662, 2026-12-15..16: two tiers each, then failed).
 */
export function testOnlyPaths(repo, sha, card) {
  if (!['bug', 'feature'].includes(card.kind) || !card.paths.length) return false;
  const testGlobs = basePolicy(repo, sha)('testGlobs');
  // A prose path may hold the fix (a doc a new test reads), and the overlay leaves prose on base, so it counts as code.
  if (!card.paths.every((p) => matchesAny(p, testGlobs))) return false;
  // A card that fixes tests red on base allows each one (keel poll's base-red card, REQ-POLL-1): the gate proves it as
  // `base-red-fixed` (REQ-GATE-52), so it can pass.
  const named = card.paths.filter((p) => !GLOB_CHAR.test(p) && !p.endsWith('/'));
  return !(named.length && named.every((p) => matchesAny(p, card.allowEdits ?? [])));
}

/**
 * A reader of one `keel.json` key at `sha`, else its default. Only the keys asked for are read: a repo whose keel.json is
 * incomplete still gets its cards checked.
 */
function basePolicy(repo, sha) {
  const text = showFile(sha, 'keel.json', repo);
  const user = text === null ? {} : JSON.parse(text);
  return (k) => (Object.hasOwn(user, k) ? user[k] : DEFAULTS[k]);
}

/**
 * The card's exactly named paths that `verificationPaths` at `sha` locks (letter case folded, as the gate matches them,
 * REQ-GATE-4), that is not genuinely new and its `allowEdits` does not list (REQ-CARD-13). Only a parsed ` (new)` path
 * absent from the base in every letter case is new here; prose that says "new" does not authorize a gate edit. The gate
 * then fails the build on `verification-file-changed` (BUI-2096, 2026-11-21). A glob or a directory in `paths` is not
 * reported: it does not say the card edits a locked file.
 */
export function lockedWithoutAllow(repo, sha, card) {
  // A directory (`.github/workflows/`) is a scope like a glob, so only the items that name one file are judged.
  const files = exactPaths({ ...card, paths: card.paths.filter((p) => !p.endsWith('/')) });
  if (!files.length) return [];
  const verificationPaths = basePolicy(repo, sha)('verificationPaths');
  const newPaths = new Set(exactPaths({ paths: card.newPaths ?? [] }).map(fold));
  const onBase = newPaths.size
    ? new Set(git(['ls-tree', '-r', '-z', '--name-only', sha], repo).split('\0').filter(Boolean).map(fold))
    : new Set();
  return files.filter((p) => {
    const genuinelyNew = newPaths.has(fold(p)) && !onBase.has(fold(p));
    return locksAny(p, verificationPaths) && !genuinelyNew && !matchesAny(p, card.allowEdits ?? []);
  });
}

/**
 * The workflows the card's `paths` marks ` (new)` that `verificationPaths` at `sha` locks and `allowEdits` does not
 * list (REQ-CARD-30): the gate keeps a new workflow locked even when marked new, since it can report a required check
 * name (REQ-GATE-71, REQ-GATE-43), so only `allowEdits` authorizes it (REQ-CARD-14). A path `exclude` holds (already
 * reported by REQ-CARD-13, as on base) is left out. Matched exactly, as the gate matches it.
 */
export function newWorkflowsInPaths(repo, sha, card, exclude = []) {
  const marked = exactPaths({ paths: card.newPaths ?? [] }).filter((p) => WORKFLOW.test(p));
  if (!marked.length) return [];
  const verificationPaths = basePolicy(repo, sha)('verificationPaths');
  return marked.filter((p) => locksAny(p, verificationPaths) && !exclude.includes(p) && !matchesAny(p, card.allowEdits ?? []));
}

/**
 * The card's exactly named paths that the gate locks as scripts or runners (REQ-CARD-16), letter case folded as the gate
 * matches them (REQ-GATE-4), that `allowEdits` does not list: the root `package.json`, whose `scripts` the test command
 * runs (a nested one holds none, REQ-GATE-42), and the runner files the base's commands run through it
 * (`runner-script-changed`). A path `exclude` holds (already reported by REQ-CARD-13) is left out.
 */
export function scriptsLockedWithoutAllow(repo, sha, card, exclude = []) {
  if (!['bug', 'feature'].includes(card.kind)) return [];
  const files = exactPaths({ ...card, paths: card.paths.filter((p) => !p.endsWith('/')) });
  if (!files.length) return [];
  const pick = basePolicy(repo, sha);
  const config = Object.fromEntries(['checks', 'testCommand', 'testFilesCommand', 'heldOutCommand'].map((k) => [k, pick(k)]));
  const runners = runnerFiles(repo, [sha], gateCommands(config));
  return files.filter(
    (p) => (fold(p) === 'package.json' || runners.has(fold(p))) && !exclude.includes(p) && !matchesAny(p, card.allowEdits ?? []),
  );
}

/**
 * Judge a card against `base` as `keel check-card` and `keel poll` both do (REQ-CARD-10, REQ-CARD-15): missing paths
 * (REQ-CARD-7), uncovered traceability files (REQ-CARD-11), locked tests only (REQ-CARD-12) and locked files without
 * allowEdits (REQ-CARD-13, then the scripts and runners of REQ-CARD-16 and the new workflows of REQ-CARD-30 in the
 * same `lockedWithoutAllow` list).
 * `messages` holds one line per reason, without a command prefix, in check-card's order; the card would build when it is
 * empty. The lists carry no base sha, so poll can compare reasons across base commits.
 */
export function judgeCard(repo, base, card) {
  const { missing } = missingOnBase(repo, base, card);
  const sha = revParse(base, repo);
  const at = sha.slice(0, 12);
  const traceability = uncoveredTraceability(repo, sha, card);
  const lockedTests = lockedTestsOnly(repo, sha, card);
  const testOnly = testOnlyPaths(repo, sha, card);
  const ids = requirementIds(repo, sha, card);
  const unallowed = lockedWithoutAllow(repo, sha, card);
  const scripts = scriptsLockedWithoutAllow(repo, sha, card, unallowed);
  const workflows = newWorkflowsInPaths(repo, sha, card, unallowed);
  const messages = [
    ...traceability.map((p) => `${p} is a traceability file on base ${at}; add it to paths: a new test must be mapped in it`),
    ...(lockedTests.length
      ? [
          `every test file in paths is on base ${at} and locked (${lockedTests.join(', ')}); add a new test file marked \`(new)\` to paths for the regression test`,
        ]
      : []),
    ...(testOnly
      ? [
          `every path is a test file, so the fix is in the tests and no red proof can fail on base unless they are red there (then list each in allowEdits); use \`kind: chore\` (or infra) and list each existing test it edits in allowEdits, or add the code path the fix changes`,
        ]
      : []),
    ...(ids?.shape ?? []).map(
      (id) =>
        `${id} does not have the shape of the requirement IDs in ${ids.file} (REQ-${idShape(ids.example)}, as ${ids.example}); a check that reads them will not see it, so rename it`,
    ),
    ...(ids?.enforced && ids.unlisted.length
      ? [
          `${ids.unlisted.join(', ')} ${ids.unlisted.length > 1 ? 'are' : 'is'} not in ${ids.file}, and ${ids.enforced} reads it; add ${ids.file} to paths so the new requirements are listed there`,
        ]
      : []),
    ...unallowed.map((p) => `${p} is locked (verification file); add it to allowEdits if the card must change it`),
    ...scripts.map((p) => `${p} is locked (scripts or runner); add it to allowEdits if the card must change it`),
    ...workflows.map((p) => `${p} is a new workflow: list it in allowEdits without (new) (REQ-CARD-14), not in paths`),
    ...missing.map(
      (p) =>
        `${p} is not on base ${at}; if the card creates it, mark it \`${asWritten(card, p)} (new)\` in paths; else merge its dependency first or fix the path`,
    ),
  ];
  return { sha, missing, traceability, lockedTests, testOnly, ids, lockedWithoutAllow: [...unallowed, ...scripts, ...workflows], messages };
}

/**
 * Missing path `p` as the hint names it (REQ-CARD-7): with its trailing `/` when a `paths` item names it as a folder, so
 * the `(new)` mark the hint gives still reads as a folder (BUI-2651, games BUI-2649: `shared (new)` failed scope).
 */
const asWritten = (card, p) =>
  card.paths.some((item) => item.endsWith('/') && item.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '') === p) ? `${p}/` : p;

/** A path without its last extension (`src/add.js` → `src/add`); a dot that starts the name is not one. */
const stem = (p) => p.replace(/(?<=[^/])\.[^./]*$/, '');

/**
 * The repo paths, without extension, that test file `test` at `text` imports (REQ-CARD-20): each quoted specifier that
 * starts with `./` or `../`, resolved from the test's directory (an extension and a directory `index` are optional), and
 * each dotted module of a `from <module> import` or `import <module>` line (leading dots are relative to the test). A
 * path written as text from the repo root is not an import: tests name fixture paths so.
 */
function importsOf(test, text) {
  const dir = posix.dirname(test);
  const out = new Set();
  const add = (p) => {
    if (p.startsWith('../') || p === '..') return; // outside the repo
    out.add(p).add(stem(p)).add(`${p}/index`).add(`${p}/__init__`);
  };
  for (const [, , spec] of text.matchAll(/(['"`])(\.{1,2}\/[^'"`\s]*)\1/g)) add(posix.normalize(posix.join(dir, spec)));
  const modules = /^[ \t]*(?:from[ \t]+(\.*)([\w.]*)[ \t]+import\b|import[ \t]+()([\w]+(?:\.[\w]+)*)[ \t]*(?:$|,|as\b))/gm;
  for (const m of text.matchAll(modules)) {
    const dots = m[1] ?? m[3];
    const mod = (m[2] ?? m[4]).replaceAll('.', '/');
    if (dots) add(posix.normalize(posix.join(dir, '../'.repeat(dots.length - 1), mod)));
    else if (mod) out.add(`\0${mod}`); // a module from any import root: matched as a path suffix below
  }
  return out;
}

/** Whether `imports` (from `importsOf`) names source file `src`. */
function importsFile(imports, src) {
  const s = stem(src);
  if (imports.has(src) || imports.has(s)) return true;
  for (const i of imports) {
    if (!i.startsWith('\0')) continue;
    const mod = i.slice(1);
    for (const want of [mod, `${mod}/__init__`]) if (s === want || s.endsWith(`/${want}`)) return true;
  }
  return false;
}

/**
 * The existing test files at `sha` that import a source file the card's `paths` names exactly (REQ-CARD-20) and that
 * `allowEdits` does not name, as `{ test, source }`: a fix that changes the source's behavior must often change the test
 * that pins the old one, which the gate locks (`existing-test-changed`). A prediction, so check-card warns.
 */
export function importingTests(repo, sha, card) {
  const named = exactPaths({ ...card, paths: card.paths.filter((p) => !p.endsWith('/')) });
  // REQ-CARD-22: a card with no exact path reads no policy here, so its output stays as before.
  if (!named.length) return [];
  const testGlobs = basePolicy(repo, sha)('testGlobs');
  const sources = named.filter((p) => !matchesAny(p, testGlobs) && exec('git', ['cat-file', '-e', `${sha}:${p}`], repo).status === 0);
  if (!sources.length) return [];
  // Only the test files that hold a source's name (or its directory's, for an index) are read.
  const word = (p) => {
    const name = basename(stem(p));
    const dir = posix.dirname(p);
    return /^(index|__init__)$/.test(name) && dir !== '.' ? basename(dir) : name;
  };
  const words = [...new Set(sources.map(word))];
  const grep = exec('git', ['grep', '-l', '-z', '-F', ...words.flatMap((w) => ['-e', w]), sha, '--'], repo);
  if (grep.status > 1) throw new Error(`git grep failed in ${repo}: ${grep.stderr.trim()}`);
  const tests = grep.stdout
    .split('\0')
    .filter(Boolean)
    .map((l) => l.slice(sha.length + 1))
    .filter((p) => matchesAny(p, testGlobs) && !matchesAny(p, card.allowEdits ?? []));
  const found = [];
  for (const test of tests) {
    const imports = importsOf(test, showFile(sha, test, repo) ?? '');
    for (const source of sources) if (importsFile(imports, source)) found.push({ test, source });
  }
  return found;
}

/** The text of the card's `## Requirements` sections, else its whole text (REQ-CARD-21). */
function requirementsText(text) {
  const parts = text.split(/^(?=## )/m).filter((s) => /^## +requirements\b/i.test(s));
  return parts.length ? parts.join('\n') : text;
}

/** A requirement about a script, or a build or test command (REQ-CARD-21); `CI` counts only in capitals. */
const SCRIPT_WORDS = /\bscripts?\b|\b(?:build|test)\s+commands?\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run|test)\b/i;
const CI_WORD = /\bCI\b/;

/**
 * When the card's requirements mention a script, CI, or a build or test command (REQ-CARD-21): the locked runner config
 * at `sha` that `allowEdits` does not name, the root `package.json` and the runner files the base's commands run
 * (`runnerFiles`, as REQ-CARD-16 locks them), each on base and named in its base letter case. A path in `exclude` (already a REQ-CARD-16 failure) is left out.
 */
export function scriptConfigsWithoutAllow(repo, sha, card, exclude = []) {
  const text = requirementsText(card.text ?? '');
  if (!SCRIPT_WORDS.test(text) && !CI_WORD.test(text)) return [];
  const pick = basePolicy(repo, sha);
  const config = Object.fromEntries(['checks', 'testCommand', 'testFilesCommand', 'heldOutCommand'].map((k) => [k, pick(k)]));
  // runnerFiles folds letter case (as the gate matches, REQ-GATE-4); the base's own names are shown and matched.
  const onBase = new Map(
    git(['ls-tree', '-r', '-z', '--name-only', sha], repo)
      .split('\0')
      .filter(Boolean)
      .map((p) => [fold(p), p]),
  );
  const folded = new Set(['package.json', ...runnerFiles(repo, [sha], gateCommands(config))]);
  const skip = new Set(exclude.map(fold));
  return [...folded]
    .filter((f) => onBase.has(f) && !skip.has(f))
    .map((f) => onBase.get(f))
    .filter((p) => !matchesAny(p, card.allowEdits ?? []));
}

/**
 * The existing test files at `sha` that a bug or feature card's `paths` names exactly and `allowEdits` does not name,
 * when the base's `keel.json` sets `approveAllowEdits` and `testFilesCommand` (REQ-CARD-23): the gate then passes an
 * edit of one only on the other family's `test-edits` verdict (REQ-GATE-44), which one provider's quota can block
 * (machine-setup BUI-1540, 2026-12-07). A path in `exclude` (already reported) is left out.
 */
export function approvalTests(repo, sha, card, exclude = []) {
  if (!['bug', 'feature'].includes(card.kind)) return [];
  const named = exactPaths({ ...card, paths: card.paths.filter((p) => !p.endsWith('/')) });
  // REQ-CARD-22: a card with no exact path reads no policy here, so its output stays as before.
  if (!named.length) return [];
  const pick = basePolicy(repo, sha);
  // Without both, the gate cannot prove the edit and locks it; REQ-CARD-12 covers that case.
  if (!pick('approveAllowEdits') || !pick('testFilesCommand')) return [];
  const testGlobs = pick('testGlobs');
  return named.filter(
    (p) =>
      matchesAny(p, testGlobs) &&
      !matchesAny(p, card.allowEdits ?? []) &&
      !exclude.includes(p) &&
      exec('git', ['cat-file', '-e', `${sha}:${p}`], repo).status === 0,
  );
}

/** Above this many tests importing one source, check-card prints one line for that source (REQ-CARD-32). */
const IMPORT_GROUP = 3;

/**
 * The REQ-CARD-20 warnings for `importing` (from `importingTests`), in its order: one line per test, but one line for
 * a source that more than `IMPORT_GROUP` tests import (REQ-CARD-32), at that source's first test. A card on
 * `src/gate.js` printed 80 lines, which hid the other warnings (BUI-2893).
 */
function importWarnings(importing) {
  const bySource = Map.groupBy(importing, ({ source }) => source);
  const grouped = new Set();
  const out = [];
  for (const { test, source } of importing) {
    const tests = bySource.get(source).map((row) => row.test);
    if (tests.length <= IMPORT_GROUP)
      out.push(
        `warning: ${test} imports ${source}; it likely needs allowEdits (add it, or say in the card why the fix leaves it unchanged)`,
      );
    else if (!grouped.has(source)) {
      grouped.add(source);
      const first = tests.slice(0, IMPORT_GROUP).join(', ');
      out.push(`warning: ${tests.length} tests import ${source} (${first}, …); add the ones the change must edit to allowEdits`);
    }
  }
  return out;
}

/**
 * Whether a card is a Bug card whose `## Prevention` section names no `Recur class:` (REQ-CARD-27): `kind: bug`, or an
 * issue labeled `Bug` (a keel block may give it another kind).
 */
function lacksRecurClass(card, labels = []) {
  const bug = card.kind === 'bug' || labels.some((l) => l.toLowerCase() === 'bug');
  return bug && preventionSection(card.text) !== null && recurClass(card.text) === null;
}

/**
 * The warnings `keel check-card` prints after its judgment (REQ-CARD-20, REQ-CARD-21, REQ-CARD-23, REQ-CARD-24,
 * REQ-CARD-25, REQ-CARD-27, REQ-CARD-29): locked files the card likely needs in `allowEdits`, requirement IDs base
 * already defines, a Bug card's Prevention that names no recur class, and a card file that needs held-out tests and
 * names none. They predict, so they do not change the exit code, and `keel poll` does not defer on them. `labels` are
 * the issue's labels when the card came from one; `fromFile` is true when the card is a file, not an issue.
 */
export function cardWarnings(repo, sha, card, judged, labels = [], fromFile = false) {
  const importing = importingTests(repo, sha, card);
  const reported = [...judged.lockedWithoutAllow, ...importing.map(({ test }) => test)];
  const ids = judged.ids;
  return [
    ...(ids && !ids.enforced && ids.unlisted.length
      ? [
          `warning: ${ids.unlisted.join(', ')} ${ids.unlisted.length > 1 ? 'are' : 'is'} not in ${ids.file}; add ${ids.file} to paths if the repo lists every requirement there`,
        ]
      : []),
    ...importWarnings(importing),
    ...approvalTests(repo, sha, card, reported).map(
      (p) =>
        `warning: ${p} is an existing test file in paths; the gate passes an edit of it only with the other model family's approval (test-edits, REQ-GATE-44), which one provider's quota can block; add it to allowEdits if the card must change it`,
    ),
    ...scriptConfigsWithoutAllow(repo, sha, card, judged.lockedWithoutAllow).map(
      (p) =>
        `warning: the requirements mention a script, CI, build or test command; ${p} is locked (scripts or runner); it likely needs allowEdits (add it, or say in the card why the fix leaves it unchanged)`,
    ),
    ...definedOnBase(repo, sha, card).map(
      (id) => `warning: ${id} is already defined on base: renumber it, or say the card changes that requirement`,
    ),
    ...(lacksRecurClass(card, labels)
      ? ['warning: Prevention names no recur class: add "Recur class: <class>" from keel report --recur']
      : []),
    ...(fromFile && lacksHeldOut(repo, sha, card)
      ? [
          `warning: a size ${card.size} ${card.kind} card needs held-out tests (heldOutRequired, REQ-GATE-10) and names no \`heldOut\`; \`keel gate --card\` fails held-out-required: add \`heldOut: <absolute dir>\`, or build it with \`keel run\`, which writes them when heldOutAuthorTier is set`,
        ]
      : []),
  ];
}

/**
 * Whether a card needs held-out tests by base's `heldOutRequired` (REQ-GATE-10) and names no `heldOut` (REQ-CARD-29):
 * the gate then fails `held-out-required` in its first stages (REQ-GATE-120).
 */
const lacksHeldOut = (repo, sha, card) =>
  !card.heldOut && ['bug', 'feature'].includes(card.kind) && basePolicy(repo, sha)('heldOutRequired').includes(card.size);

/**
 * `warning: waits for <id>: <open|completed, not merged on base>` for each prerequisite `keel poll` would wait on
 * (REQ-CARD-28): the poll's own rule, `prerequisiteWaits` (REQ-LINEAR-20, -26, -65), with base's commits as the merged
 * test (REQ-LINEAR-64). A state Linear cannot read is logged as the poll logs it and not waited on; with no
 * `issueState`, a named prerequisite outside the open issues is not read.
 */
async function prerequisiteWarnings({ repo, base, issue, open, project, issueState, log }) {
  const readState = async (id) => {
    if (!issueState) return { error: 'no Linear client to read it' };
    try {
      return await issueState(id);
    } catch (e) {
      // REQ-LINEAR-26: a prerequisite Linear cannot read is not waited on; a missing key (REQ-CLI-19) or no network
      // (REQ-LINEAR-40) stops check-card.
      if (e instanceof LinearKeyError || networkFailure(e)) throw e;
      return { error: e.message };
    }
  };
  const waits = await prerequisiteWaits(issue, {
    openIds: new Set(open.map((i) => i.id)),
    project: project(),
    readState,
    isMerged: (id) => mergedCommit(repo, base, id) !== null,
    log: (m) => log(`check-card ${issue.id}: ${m}`),
  });
  return waits.map(({ id, why }) => `warning: waits for ${id}: ${why}`);
}

/** Text with every run of whitespace (line breaks too) as one space, trimmed (REQ-CARD-26). */
const squash = (text) => text.replace(/\s+/g, ' ').trim();

/**
 * The `[shared]` lines of the parent issue's `## Requirements` that the issue's own `## Requirements` (its whole
 * description when it has none, as `requirementsText` reads it) does not hold word for word (REQ-CARD-26),
 * whitespace-normalized and without their list marker: a product card that drops one builds the feature to another spec
 * than its sibling products (BUI-2376 and BUI-2377 drifted apart that way). The issue's description is read, not the
 * mapped card, whose `## Requirements` also holds the context above the first heading (`cardFromIssue`). An issue with
 * no parent, or a parent with no `[shared]` line, gives none.
 */
export function missingShared(issue) {
  const shared = sectionText(issue.parent?.description ?? '', 'Requirements')
    .split('\n')
    .filter((line) => line.includes('[shared]'))
    .map((line) => squash(line).replace(/^(?:[-*+]|\d+[.)])\s+/, ''));
  if (!shared.length) return [];
  const own = squash(requirementsText(issue.description ?? ''));
  return shared.filter((line) => !own.includes(line));
}

/** The card of an open issue, as `keel poll` maps it (REQ-LINEAR-2); a mapping error is a CardError (REQ-CARD-9). */
async function issueCard(id, issues, command = 'check-card') {
  return (await issueAndCard(id, issues, command)).card;
}

/**
 * The open issue `id`, its card (`issueCard`), and the project's open issues; check-card reads the issue's labels too
 * (REQ-CARD-27), and the open issues for its prerequisites (REQ-CARD-28).
 */
async function issueAndCard(id, issues, command = 'check-card') {
  const open = await issues();
  const issue = open.find((i) => i.id === id);
  if (!issue) throw new UsageError(`${command}: ${id} is not an open issue of the project`);
  try {
    return { issue, open, card: cardFromIssue(issue) };
  } catch (e) {
    if (e instanceof CardError) throw e;
    // REQ-CARD-9, REQ-LINEAR-3: cardFromIssue throws a plain Error for an issue it cannot map (no description, an
    // external block); keel poll skips that issue with the message, so check-card reports the same message.
    throw new CardError(`${id}: ${e.message}`);
  }
}

/**
 * The per-card held-out dir `keel run` writes for issue `id` (run.js `heldDir`, REQ-RUN-17), keyed by the checkout `keel
 * run` was given, as `<repo>-<hash>-<id>`. `repo` may be that checkout or a linked worktree of it, such as the one the
 * run built in, so the checkout itself is tried first and then the primary worktree. Returns `{ dir, exists }`; when
 * no candidate exists, `dir` is the primary worktree's, the one `keel run` writes (REQ-CARD-18).
 */
export function runHeldOutDir(repo, id) {
  const dirs = [...new Set([resolve(repo), mainWorktree(repo)])].map((r) =>
    join(stateDir(), 'heldout', `${basename(r)}-${createHash('sha256').update(r).digest('hex').slice(0, 8)}-${id}`),
  );
  const found = dirs.find((d) => existsSync(d));
  return found ? { dir: found, exists: true } : { dir: dirs.at(-1), exists: false };
}

/**
 * The card `keel gate --card <ISSUE-ID>` gates with (REQ-CARD-17, REQ-CARD-18): the open issue mapped as `keel run`
 * maps it (`cardFromIssue`), so the gate gets its kind, size, paths and allowEdits. A card without its own `heldOut`
 * gets the held-out dir `keel run` wrote for it; when that dir does not exist, `heldOutExpected` names it, so a gate
 * that needs held-out tests says where they belong.
 */
export async function gateCardForIssue({ repo, id, issues }) {
  const card = await issueCard(id, issues, 'gate');
  if (card.heldOut) return card;
  const { dir, exists } = runHeldOutDir(repo, id);
  return exists ? { ...card, heldOut: dir } : { ...card, heldOutExpected: dir };
}

/** The `keel gate` hint for a `keel/<ISSUE-ID>` branch gated without `--card` (REQ-CARD-19), else null. */
export function issueBranchHint(repo) {
  const branch = exec('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], repo);
  const id = branch.status === 0 ? /^keel\/([A-Z]+-[0-9]+)$/.exec(branch.stdout.trim())?.[1] : null;
  return id ? `branch keel/${id}: pass --card ${id} to gate with its card` : null;
}

/**
 * `keel check-card <ISSUE-ID | card.md>` (REQ-CARD-7..10): parse the card as `keel poll` would and list each exactly
 * named path that is not on `base` and not marked new, and, for an issue, each `[shared]` requirement of its parent
 * that the card drops (REQ-CARD-26) and, as warnings, each prerequisite the poll waits on (REQ-CARD-28). `issues`
 * returns the project's open issues and `project()` its name; `issueState(id)` reads another issue's
 * `{ state, project }` (without it, a named prerequisite outside the open issues is not read). They are called only
 * for an issue ID. Returns the exit code: 0 when the card would build, 1 when it would be skipped or deferred.
 */
export async function checkCard({ repo, base, target, issues, project = () => null, issueState = null, log, isFile = () => false }) {
  let card;
  let labels = [];
  let shared = [];
  let found = null;
  try {
    if (ISSUE_ID.test(target) && !isFile(target)) {
      found = await issueAndCard(target, issues);
      card = found.card;
      labels = found.issue.labels ?? [];
      shared = missingShared(found.issue).map((line) => `shared requirement missing from parent ${found.issue.parent.id}: ${line}`);
    } else card = readCard(target);
  } catch (e) {
    // REQ-CLI-19: a missing Linear key is not a bad card; it stops the command (one line, exit 2) like `gate --card`.
    if (!(e instanceof CardError) || e instanceof LinearKeyError) throw e;
    log(e.message); // REQ-CARD-9: the parser's message, before any git read
    return 1;
  }
  if (exec('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`], repo).status !== 0)
    throw new UsageError(`check-card: --base ${base} is not a commit in ${repo}`);
  // An issue base already names as merged is not built (REQ-LINEAR-64), so its card is not judged (REQ-CARD-25).
  const merged = ISSUE_ID.test(card.id) ? mergedCommit(repo, base, card.id) : null;
  if (merged) {
    log(`check-card ${card.id}: already merged on base in ${merged.sha.slice(0, 7)} (${merged.subject})`);
    return 1;
  }
  const judged = judgeCard(repo, base, card);
  const { sha } = judged;
  // REQ-CARD-26: a dropped shared requirement fails check-card only; `keel poll` does not judge it (not in judgeCard).
  const messages = [...judged.messages, ...shared];
  const waits = found ? await prerequisiteWarnings({ repo, base, issue: found.issue, open: found.open, project, issueState, log }) : [];
  // REQ-CARD-22: with no warning, the output and the exit code are as before.
  for (const m of [...messages, ...cardWarnings(repo, sha, card, judged, labels, !found), ...waits]) log(`check-card ${card.id}: ${m}`);
  if (messages.length) return 1;
  log(`check-card ${card.id}: pass (every exact path is on base ${sha.slice(0, 12)} or marked new)`);
  return 0;
}
