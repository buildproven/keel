import { spawnSync } from 'node:child_process';
import { GLOB_CHAR, globMatches } from './glob.js';

/** Prose files: no code markers in them, and a change to only these is a doc change (REQ-GATE-25). */
export const PROSE = new Set(['.md', '.txt', '.rst']);

export const matchesAny = (path, globs) => globs.some((g) => globMatches(path, g));

/**
 * Case-insensitive match for the files a tool opens by name (REQ-GATE-4): on a case-insensitive filesystem (APFS, NTFS)
 * a tool that opens `pytest.ini` reads `PYTEST.INI`. Only for `verificationPaths`: test globs are naming conventions
 * (`*Test.java` must not match `Latest.java`), and folding an allow list (`allowEdits`, `paths`) would widen it.
 */
export const fold = (path) => path.toLowerCase();
export const locksAny = (path, globs) => globs.some((g) => globMatches(fold(path), fold(g)));

// Line heuristics: they catch the common forms, not every computed or multi-line variant.
// Covers JS/TS, Python, Go, Rust, Ruby, Java/Kotlin, C#, PHP (REQ-PROJ-3).
const SKIP_MARKERS = [
  /\b(?:it|test|describe|context|suite)\.(?:skip|only|todo)\b/, // JS/TS
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/, // Python (pytest)
  /@unittest\.(?:skip|expectedFailure)\b/, // Python (unittest)
  /\{\s*skip\s*:\s*true/, // generic config object
  /\bt\.Skip(?:f|Now)?\s*\(/, // Go
  /#\[(?:ignore|should_panic)\]/, // Rust
  /^\s*skip\s+["'].*["']\s+do\b/, // Ruby (minitest/rspec `skip "..." do`)
  /@(?:Disabled|Ignore)\b/, // Java/JUnit, Kotlin
  /\[Ignore(?:\(|\b)/, // C# (NUnit/MSTest)
  /->\s*markTestSkipped\s*\(/, // PHP (PHPUnit)
];

// Skip and focus calls, which a JS/TS comment may name without making one (REQ-GATE-125). A receiver does not exempt a
// call: `RSpec.fdescribe(`, `globalThis.fit(` and `jasmine.getEnv().fit(` all focus.
const CALL_MARKERS = [
  /\bx(?:it|describe|test)\s*\(/, // JS/TS (xit/xdescribe)
  /\bf(?:it|describe)\s*\(/, // JS/TS (fit/fdescribe)
];

const BYPASS_MARKERS = [
  /eslint-disable/, // JS/TS
  /\/\*\s*eslint\s+[@\w/-]+\s*:/, // JS/TS inline rule config (`/* eslint rule: "off" */`)
  /\b(?:oxlint-disable|deno-lint-ignore|biome-ignore|prettier-ignore)\b/, // JS/TS linters and formatter
  /@ts-(?:ignore|nocheck|expect-error)\b/, // TS
  /#\s*type:\s*ignore/, // Python (mypy)
  /#\s*noqa\b/, // Python (flake8/ruff)
  /#\s*ruff:\s*noqa\b/, // Python (ruff, file-level)
  /#\s*pyright:\s*(?:ignore|basic)\b/, // Python (pyright)
  /#\s*mypy:\s*(?:ignore-errors|disable-error-code)\b/, // Python (mypy, file-level)
  /#\s*pylint:\s*disable\b/, // Python (pylint)
  /--no-verify\b/, // git hook bypass
  /(?:istanbul|c8)\s+ignore/, // JS coverage
  /#\s*pragma:\s*no\s*cover/, // Python coverage
  /\/\/\s*nolint\b/, // Go (golangci-lint)
  /#\[allow\(/, // Rust
  /#\s*rubocop:disable\b/, // Ruby
  /@SuppressWarnings\s*\(/, // Java/Kotlin
  /#pragma\s+warning\s+disable\b/, // C#
  /@phpstan-ignore/, // PHP (PHPStan)
  /@psalm-suppress\b/, // PHP (Psalm)
  /#\s*shellcheck\s+disable=/, // shell
];

const hits = (lines, isHit, rule) =>
  lines.filter(isHit).map(({ path, line, text }) => ({ rule, path, line, text: text.trim().slice(0, 160) }));
const matches =
  (patterns) =>
  ({ text }) =>
    patterns.some((p) => p.test(text));

// The TypeScript `any` escape counts only on a code line of a JS/TS file: in a comment or another language,
// `: any` is English ("open: any GitHub login"), as in 10 of 12 hits in 14 days to 2026-12-06 (REQ-GATE-87, REQ-GATE-88).
const ANY_TYPE = /:\s*any\b|\bas\s+any\b|<any>/;
const JS_TS = /\.(?:jsx?|[cm]js|tsx?|[cm]ts|vue|svelte)$/i;
// A JSDoc `* text` line (not `* (expr)`, a continued product); a `#` line, not a private field (`#cache: any`).
const COMMENT_LINE = /^\s*(?:\*(?=\s|$)(?!\s*\()|#(?![\w$]))/;
/**
 * The code left on a line once its comments are removed, so a comment cannot hide code that follows it, and a `//` or
 * `/*` inside a string ('**\/*.ts', "http://x") is not a comment (REQ-GATE-88). One pass tracks strings and comments.
 */
export function codeOf(text) {
  let s = text;
  const close = /^\s*\*\//.exec(s); // the end of a block comment opened on an earlier line
  if (close) s = s.slice(close[0].length);
  else if (COMMENT_LINE.test(s)) return '';
  let out = '';
  let quote = null; // the open string's quote, or null
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      out += c;
      if (c === '\\') out += s[++i] ?? '';
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
    } else if (c === '\\') {
      out += c + (s[++i] ?? ''); // in a regex literal, `\/\/` opens no comment
    } else if (c === '/' && s[i + 1] === '/') {
      break; // a line comment runs to the end
    } else if (c === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end === -1) break; // a block comment that runs past this line
      out += ' ';
      i = end + 1;
    } else out += c;
  }
  return out;
}
const anyType = ({ path, text }) => JS_TS.test(path) && ANY_TYPE.test(codeOf(text));
const bypass = matches(BYPASS_MARKERS);

const skip = matches(SKIP_MARKERS);
const call = matches(CALL_MARKERS);
// Comments are removed only in JS/TS, whose syntax `codeOf` reads; other languages are read whole (REQ-GATE-125).
const skipCall = ({ path, text }) => call({ text: JS_TS.test(path) ? codeOf(text) : text });

export const findSkipMarkers = (lines) => hits(lines, (l) => skip(l) || skipCall(l), 'skip-marker');
export const findBypassMarkers = (lines) => hits(lines, (l) => bypass(l) || anyType(l), 'bypass-marker');

/**
 * Whether a card scope item covers `path` (REQ-GATE-94): it matches as a glob, or it has no glob character and, without
 * a leading `./` or trailing `/`, names a directory the path is under. The cards skill writes a directory bare (`test`).
 */
const covers = (path, item) => {
  if (globMatches(path, item)) return true;
  const dir = GLOB_CHAR.test(item) ? '' : item.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return dir !== '' && path.startsWith(`${dir}/`);
};

/** Whether any of a card's `paths` (or `allowEdits`) items covers `path` (REQ-GATE-94): scope, naming, and lease alike. */
export const coversAny = (path, items) => items.some((item) => covers(path, item));

/** Changed paths that no allowed item covers (REQ-GATE-9, REQ-GATE-94). */
export const outOfScope = (paths, allowed) => (allowed.length ? paths.filter((p) => !coversAny(p, allowed)) : []);

/**
 * Changed paths outside a card: its `paths` and `allowEdits` (REQ-GATE-50; allowEdits alone never turns scope on), and
 * each file keel.json `generated` builds, which follows its source and so is always in scope (REQ-GATE-119).
 */
export const outOfCardScope = (paths, card, generated = {}) =>
  card.paths.length ? outOfScope(paths, [...card.paths, ...card.allowEdits]).filter((p) => !Object.hasOwn(generated, p)) : [];

// A file an interpreter runs (`node x.mjs`, `sh ./x.sh`, `python -u x.py`) or a script executed directly (`./x.sh`).
const FILE_TOKEN =
  /(?:\b(?:node|sh|bash|zsh|python3?|tsx|ts-node|bun|deno\s+run)\s+(?:-[\w-]+\s+)*|(?:^|[;&|(]\s*))\.?\/?((?:[\w@.-]+\/)*[\w@.-]+\.(?:c?m?js|ts|sh|py))\b/g;
// A package.json script a command runs: `npm test`, `npm run x`, `pnpm run-script x`, `yarn x`, `bun run x`.
const SCRIPT_REF = /(?:^|[;&|(]\s*|\s)(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g;

/**
 * Repo files the configured commands run (REQ-GATE-4): files named in the commands themselves and in the
 * package.json scripts they invoke, followed through scripts that run other scripts (with pre/post hooks at
 * each level; a cycle ends at the first repeat). Locked like runner configs.
 */
export function scriptPaths(pkgText, commands) {
  const { texts } = scriptWalk(pkgText === null ? {} : (JSON.parse(pkgText).scripts ?? {}), commands);
  return [...new Set(texts.flatMap((t) => [...t.matchAll(FILE_TOKEN)]).map((m) => m[1]))];
}

/**
 * The commands and the package.json scripts they run, with their pre/post hooks, followed through scripts that run
 * scripts (a cycle ends at the first repeat): `names` of the scripts and `texts` of the commands and scripts. The test
 * scope reads the texts for a chained test command (REQ-GATE-103).
 */
export function scriptWalk(scripts, commands) {
  const texts = [...commands];
  const names = new Set();
  for (let i = 0; i < texts.length; i++)
    for (const [, name] of texts[i].matchAll(SCRIPT_REF))
      for (const n of [`pre${name}`, name, `post${name}`])
        if (!names.has(n) && typeof scripts[n] === 'string') {
          names.add(n);
          texts.push(scripts[n]);
        }
  return { names, texts };
}

// node options that run only some tests of a file, so a file a glob names may still not run in full (REQ-GATE-33).
const TEST_FILTER = /--test-(?:name-pattern|skip-pattern|only|shard)\b/;
// A file argument: a path, a glob, or a script.
const FILE_ARG = /[/*]|\.[cm]?[jt]sx?$/;
let nodeOptions;
/**
 * The options that `node --help` of the running node lists, each true when it takes a value written `--opt value`
 * (`--import=...`, `--print [...]`), false when it takes none (`--cpu-prof`) or only with `=` (`--inspect[=port]`). Read from node itself,
 * since a hand list misses options (REQ-GATE-33).
 */
function nodeOptionValues() {
  if (!nodeOptions) {
    const help = spawnSync(process.execPath, ['--help'], { encoding: 'utf8' });
    if (help.status !== 0) throw new Error(`node --help failed: ${help.error?.message ?? help.stderr}`);
    nodeOptions = new Map();
    // `  -r, --require=...   desc`, `  --loader, --experimental-loader=...`, `  -p, --print [...]`, `  --inspect[=port]`:
    // the aliases share the value of the last one.
    for (const [, column] of help.stdout.matchAll(/^ {2}(-\S.*?)(?: {2,}|$)/gm)) {
      const value = /(?<!\[)=| \[/.test(column);
      for (const alias of column.split(', ')) nodeOptions.set(alias.match(/^--?[\w-]+/)[0], value);
    }
  }
  return nodeOptions;
}

/**
 * The file globs that `node --test` runs in shell command `text` (REQ-GATE-33): the file arguments after `node` in each
 * part of the command that has `--test`. An unquoted `**` is the shell's, which stays in one directory like `*`; a
 * quoted one is node's own, which spans directories; `--` ends the options. None when the command filters tests by name
 * or shard or changes directory, since then a file that matches may not run in full, or the globs are not relative to
 * the repo root, or when an option `node --help` does not list comes right before a file word, which may be its value.
 */
export function nodeTestGlobs(text) {
  if (untargetable(text)) return [];
  const globs = [];
  for (const part of text.split(/[;&|\n]+/)) {
    const words = [...part.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => ({ word: m[1] ?? m[2] ?? m[3], quoted: !m[3] }));
    const node = words.findIndex((w) => !w.quoted && w.word === 'node');
    if (node < 0 || !words.slice(node + 1).some((w) => w.word === '--test')) continue;
    const args = words.slice(node + 1);
    for (let i = 0, options = true; i < args.length; i++) {
      const { word, quoted } = args[i];
      if (options && word === '--') options = false;
      else if (options && word.startsWith('-')) {
        const takesValue = word.includes('=') ? false : nodeOptionValues().get(word);
        if (takesValue)
          i++; // skip the option's value
        else if (takesValue === undefined && args[i + 1] && FILE_ARG.test(args[i + 1].word)) return []; // not node's: a flag, or an option and its value?
      } else if (FILE_ARG.test(word)) globs.push(quoted ? word : word.replaceAll('**', '*'));
    }
  }
  return globs;
}

const untargetable = (text) => TEST_FILTER.test(text) || /(^|[;&|(]\s*)cd\s/.test(text);

/**
 * The `node --test` file globs that `commands` run, directly or through the package.json scripts they invoke
 * (REQ-GATE-33). None when any of them filters tests or changes directory: `npm test -- --test-name-pattern=x`
 * passes the filter on to the script.
 */
export function commandTestGlobs(pkgText, commands) {
  const { texts } = scriptWalk(pkgText === null ? {} : (JSON.parse(pkgText).scripts ?? {}), commands);
  return texts.some(untargetable) ? [] : texts.flatMap(nodeTestGlobs);
}

// package.json keys that configure a test, lint, or format tool; a change redefines "passing" (REQ-GATE-4).
const PACKAGE_TOOL_KEYS = ['jest', 'mocha', 'ava', 'c8', 'nyc', 'eslintConfig', 'eslintIgnore', 'prettier'];

/** True when the tool-config keys of package.json differ between two versions (null = file absent). */
export function packageToolConfigChanged(before, after) {
  const keys = (text) => {
    const pkg = text === null ? {} : JSON.parse(text);
    return JSON.stringify(PACKAGE_TOOL_KEYS.map((k) => pkg[k] ?? null));
  };
  return keys(before) !== keys(after);
}

/** True when package.json "scripts" differ between two versions (null = file absent). */
export function scriptsChanged(before, after) {
  // A missing file has no scripts, so adding or removing a package.json without scripts changes none (REQ-GATE-4).
  const scripts = (text) => JSON.stringify(text === null ? {} : (JSON.parse(text).scripts ?? {}));
  return scripts(before) !== scripts(after);
}

// The non-registry sources REQ-GATE-54 names, and no others: a candidate cannot invent a prefix to skip the check.
const NON_REGISTRY_SOURCE = /^(?:file:|git:|git\+(?:https?|ssh|file):|github:|gitlab:|bitbucket:|ssh:|git@)/i;
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const LOCK_STRING_FIELDS = ['version', 'resolved', 'integrity'];
/** Why a parsed candidate package-lock cannot be verified, or null when its shape is valid (REQ-GATE-54). */
function lockfileShapeProblem(lock) {
  if (!isPlainObject(lock)) return 'candidate package-lock.json is not an object';
  if (![1, 2, 3].includes(lock.lockfileVersion)) return 'candidate package-lock.json has no valid lockfileVersion (1, 2, or 3)';
  if (lock.lockfileVersion === 1) return null; // v1 keeps entries under `dependencies` and has no `packages` map.
  if (!isPlainObject(lock.packages)) return 'candidate package-lock.json has no packages map';
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!isPlainObject(entry)) return `candidate package-lock.json entry ${JSON.stringify(path)} is not an object`;
    const field = LOCK_STRING_FIELDS.find((name) => name in entry && typeof entry[name] !== 'string');
    if (field) return `candidate package-lock.json entry ${JSON.stringify(path)} has a non-string ${field}`;
  }
  return null;
}

const hasValue = (entry, field) => typeof entry?.[field] === 'string' && entry[field].length > 0;
const nonRegistrySource = (value) =>
  typeof value === 'string' && (NON_REGISTRY_SOURCE.test(value) || /^https?:\/\/.*\.git(?:[#?]|$)/i.test(value));

/**
 * Problems in a candidate package-lock whose registry entries lose verification fields they had at the merge base
 * (REQ-GATE-54). Bundled, linked, file, and git sources do not use registry tarball verification fields.
 */
export function lockfileIntegrityProblems(beforeText, afterText) {
  if (afterText === null) return [];
  let afterLock;
  try {
    afterLock = JSON.parse(afterText);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [{ rule: 'lockfile-integrity', path: 'package-lock.json', detail: 'candidate package-lock.json is not valid JSON' }];
  }
  const malformed = lockfileShapeProblem(afterLock);
  if (malformed) return [{ rule: 'lockfile-integrity', path: 'package-lock.json', detail: malformed }];
  const after = afterLock.packages;
  if (beforeText === null) return [];
  let before;
  try {
    before = JSON.parse(beforeText)?.packages;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return []; // REQ-GATE-54 needs a valid merge-base entry to prove that verification fields were dropped.
  }
  if (!isPlainObject(before) || !isPlainObject(after)) return [];
  const problems = [];
  for (const [path, entry] of Object.entries(after)) {
    const previous = before[path];
    // Every candidate entry is an object (lockfileShapeProblem); its version is not trusted to decide whether it is checked.
    if (!isPlainObject(previous)) continue;
    if (entry.inBundle === true || previous.inBundle === true || entry.link === true || previous.link === true) continue;
    if ([entry.version, entry.resolved, previous.version, previous.resolved].some(nonRegistrySource)) continue;
    if (
      hasValue(previous, 'integrity') &&
      hasValue(previous, 'resolved') &&
      (!hasValue(entry, 'integrity') || !hasValue(entry, 'resolved'))
    )
      problems.push({ rule: 'lockfile-integrity', path });
  }
  return problems;
}

// Tools whose pyproject.toml tables configure tests, lint, or types; a change here redefines "passing" (REQ-PROJ-4).
// Other tables (dependencies, build-system, project metadata, other tools) stay free to change.
const LOCKED_TOOLS = new Set(['pytest', 'ruff', 'mypy', 'pyright', 'coverage']);

/** A key path that reaches a locked tool, or the bare `tool` table that can hold any of them. */
const locksTool = (parts) => parts[0] === 'tool' && (parts.length === 1 || LOCKED_TOOLS.has(parts[1]));

const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };

/** A TOML basic string at s[i] (the opening quote): its decoded text and the index after it, or null if malformed. */
function basicString(s, i) {
  let out = '';
  for (let j = i + 1; j < s.length && s[j] !== '\n'; j++) {
    if (s[j] === '"') return { text: out, end: j + 1 };
    if (s[j] !== '\\') {
      out += s[j];
      continue;
    }
    const e = s[++j];
    const hex = { u: 4, U: 8, x: 2 }[e];
    if (hex) {
      const h = s.slice(j + 1, j + 1 + hex);
      if (!/^[0-9a-fA-F]+$/.test(h) || h.length !== hex) return null;
      out += String.fromCodePoint(parseInt(h, 16));
      j += hex;
    } else if (e in ESCAPES) out += ESCAPES[e];
    else return null;
  }
  return null;
}

/** A dotted TOML key at the start of s: its decoded parts and the rest of s, or null if it does not read as a key. */
function parseKey(s) {
  const parts = [];
  let i = 0;
  const ws = () => {
    while (s[i] === ' ' || s[i] === '\t') i++;
  };
  for (;;) {
    ws();
    if (s[i] === '"') {
      const str = basicString(s, i);
      if (!str) return null;
      parts.push(str.text);
      i = str.end;
    } else if (s[i] === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0 || s.slice(i, j).includes('\n')) return null;
      parts.push(s.slice(i + 1, j));
      i = j + 1;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(s.slice(i));
      if (!bare) return null;
      parts.push(bare[0]);
      i += bare[0].length;
    }
    ws();
    if (s[i] !== '.') return { parts, rest: s.slice(i) };
    i++;
  }
}

/**
 * The statements of a TOML text: each table header or key/value, with every line of a multi-line value. Strings,
 * multi-line strings, comments, and open brackets are tracked, so a `[`, `#`, or newline inside them does not split
 * or start a statement.
 */
function statements(text) {
  const out = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const triple = text.startsWith('"""', i) ? '"""' : text.startsWith("'''", i) ? "'''" : null;
    if (triple) {
      // Up to two quotes may end the content right before the closing delimiter (`""""` is `"` then `"""`).
      let j = i + 3;
      while (j < text.length && !text.startsWith(triple, j)) j += triple === '"""' && text[j] === '\\' ? 2 : 1;
      let end = j + 3;
      while (end < j + 5 && text[end] === triple[0]) end++;
      i = end - 1;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += c === '"' && text[j] === '\\' ? 2 : 1;
      i = text[j] === c ? j : j - 1;
    } else if (c === '#') {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === '\n' && depth <= 0) {
      out.push(text.slice(start, i));
      start = i + 1;
      depth = 0;
    }
  }
  out.push(text.slice(start));
  return out;
}

/**
 * Text of the locked tool settings in a pyproject.toml (REQ-PROJ-4): every statement whose full key (its table plus
 * its own dotted key, quoted keys decoded as TOML decodes them) reaches a locked tool, or the bare `tool` table. A
 * header or key that does not read as TOML is locked, and so is everything under a header it cannot read: an unknown
 * shape fails closed.
 */
function toolSectionsText(tomlText) {
  const kept = [];
  let table = [];
  for (const statement of statements(tomlText)) {
    const t = statement.trim();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('[')) {
      const array = t.startsWith('[[');
      const key = parseKey(t.slice(array ? 2 : 1));
      const close = array ? /^\]\]\s*(?:#.*)?$/ : /^\]\s*(?:#.*)?$/;
      table = key && close.test(key.rest) ? key.parts : null;
      if (!table || locksTool(table)) kept.push(statement);
      continue;
    }
    const key = parseKey(t);
    if (!table || !key || !/^=/.test(key.rest.trimStart()) || locksTool([...table, ...key.parts])) kept.push(statement);
  }
  return kept.join('\n');
}

/** True when the tool sections of pyproject.toml differ between two versions (null = file absent). */
export function pyprojectToolSectionsChanged(before, after) {
  const text = (t) => (t === null ? null : toolSectionsText(t));
  return text(before) !== text(after);
}

// One argument a test script may gain (REQ-GATE-42): a path or glob, optionally quoted, with no shell syntax and no
// leading `-`, so it can be neither an option nor a command.
const ARG = /^(['"]?)([\w@.*?/][\w@.*?/-]*)\1$/;

/**
 * Why a package.json `scripts` change may weaken the test run (REQ-GATE-42), or null when it is append-only: the same
 * script names, and each changed script is one the test command runs whose new text is its old text plus arguments
 * that each name test files (they match `testGlobs`) after an old text that already ends with one. A runner that
 * already lists test files only gains files; one that discovered every test would be narrowed by a first file.
 */
export function scriptsAppendOnly(before, after, commands, testGlobs) {
  if (before === null || after === null) return 'package.json is new or deleted';
  const b = JSON.parse(before).scripts ?? {};
  const a = JSON.parse(after).scripts ?? {};
  const keys = (s) => JSON.stringify(Object.keys(s).sort());
  if (keys(b) !== keys(a)) return 'a script was added or removed';
  const run = scriptWalk(b, commands).names;
  const isTestArg = (t) => {
    const m = ARG.exec(t);
    return Boolean(m) && matchesAny(m[2], testGlobs);
  };
  for (const name of Object.keys(b)) {
    if (a[name] === b[name]) continue;
    if (!run.has(name)) return `script ${name} changed, and the test command does not run it`;
    if (typeof a[name] !== 'string' || !a[name].startsWith(b[name])) return `script ${name} is not its old text with arguments appended`;
    if (!isTestArg(b[name].trim().split(/\s+/).at(-1))) return `script ${name} does not end with a test file, so a new one would narrow it`;
    const suffix = a[name].slice(b[name].length);
    // Text glued to the old last argument is not a new argument: it turns that test file into another path.
    if (!/^\s/.test(suffix)) return `script ${name} changes its last argument, so it no longer names the same test file`;
    const wrong = suffix
      .trim()
      .split(/\s+/)
      .find((t) => !isTestArg(t));
    if (wrong !== undefined) return `script ${name} gains ${JSON.stringify(wrong)}, which is not a test file`;
  }
  return null;
}

// Test declarations and assertions by line heuristics, as for skip markers (REQ-GATE-44). Named tests: JS/TS `it`/
// `test`, Ruby `it '…' do`, Python `def test_*`, Go `func Test*`. Unnamed: Rust `#[test]`, JUnit `@Test`, xUnit. Each
// pattern runs on masked code (see `masked`); a named test's name group is read from the original text at its indices.
// A method call (`t.test('sub', fn)`) is a test only when an argument follows its name, so `/a/.test('x')` and
// `RE.test("x")` (RegExp.prototype.test) are not (REQ-GATE-95).
const NAMED_TESTS = [
  /(?<![\w$.])(?:it|test)\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/dg,
  /\.(?:it|test)\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*,/dg,
  /\b(?:it|specify)\s+(['"])((?:\\.|(?!\1).)*)\1\s+do\b/dg,
  /^\s*(?:async\s+)?def\s+()(test\w*)/dgm,
  /^func\s+()(Test\w+)\s*\(/dgm,
];
const UNNAMED_TESTS = [/#\[test\]/g, /@Test\b/g, /\[(?:Test|Fact|Theory|TestMethod)\]/g];
const ASSERTIONS = [
  /\b(?:assert|expect|should|refute|verify)\w*(?:\.\w+)*\s*[(!]/g, // assert(, assert.equal(, assertEqual(, expect(, assert_eq!(
  /^\s*assert\s/gm, // Python `assert x`
  /\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/g, // Go
];

/** Whether a `/` at `i` starts a regex literal: the code before it (already masked) ends a line, or ends in one of
 * `(,=:[!&|?{};` or the word `return`. After an identifier, a number, `)` or `]` it is division. A `/>` after `}` or
 * at a line start closes a JSX tag (REQ-GATE-44) unless it closes on the line, its body opens no `(` or `{` it does not
 * close (outside a `[...]` class), and its flags are followed by the end of the line or one of `.)],;`, as `/>/.test(s)`
 * is (REQ-GATE-96). So `<A b={c} /></i>` (then `>`), `<A /> ; expect(a/d)` and `<A /> {x / i}` stay JSX. */
function regexStarts(out, i, text) {
  let k = i - 1;
  while (k >= 0 && (out[k] === ' ' || out[k] === '\t')) k--;
  const lineStart = k < 0 || out[k] === '\n' || out[k] === '\r';
  if ((lineStart || out[k] === '}') && out[i + 1] === '>') {
    const end = regexEnd(text, i);
    return end >= 0 && balanced(text, i + 1, end) && /^[dgimsuyv]*(?:[.)\],;\r\n]|$)/.test(text.slice(end + 1));
  }
  if (lineStart) return true;
  if ('(,=:[!&|?{};'.includes(out[k])) return true;
  let w = k;
  while (w >= 0 && /[\w$]/.test(out[w])) w--;
  return out.slice(w + 1, k + 1).join('') === 'return';
}

/** Whether `text[from, to)`, read as a regex body, closes every `(` and `{` it opens outside a `[...]` class (REQ-GATE-96). */
function balanced(text, from, to) {
  const open = [];
  let inClass = false;
  for (let k = from; k < to; k++) {
    const c = text[k];
    if (c === '\\') k++;
    else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '(' || c === '{') open.push(c === '(' ? ')' : '}');
    else if ((c === ')' || c === '}') && open.pop() !== c) return false;
  }
  return open.length === 0;
}

/** The index of the `/` that closes a regex literal opened at `i`, or -1 if the line has none (REQ-GATE-44). */
function regexEnd(text, i) {
  let inClass = false;
  for (let k = i + 1; k < text.length && text[k] !== '\n'; k++) {
    if (text[k] === '\\') k++;
    else if (text[k] === '[') inClass = true;
    else if (text[k] === ']') inClass = false;
    else if (text[k] === '/' && !inClass) return k;
  }
  return -1;
}

/**
 * The code of a test file with comments and the contents of string literals blanked to spaces (newlines kept, so
 * offsets and lines match the text), so a commented-out check, or a test call or assertion written as text in a string,
 * does not count (REQ-GATE-44). Comments: `//`, `/* *\/`, and `#` at a line start or after whitespace (not `#[` or
 * `#!`). Strings: `'…'` and `"…"` end at their line, a triple-quoted one and a template literal may span lines.
 * JS regex literals: a `/` where an expression starts (see `regexStarts`) up to its closing unescaped `/` on the same
 * line, outside a `[...]` class, so a quote in a pattern does not open a string; with no closing `/` it is division.
 */
function masked(text) {
  const out = [...text];
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  const lineEnd = (k) => (text.indexOf('\n', k) < 0 ? text.length : text.indexOf('\n', k));
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const two = text.slice(i, i + 2);
    if (two === '/*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (two === '//' || (c === '#' && (i === 0 || /\s/.test(text[i - 1])) && !'[!'.includes(text[i + 1] ?? ''))) {
      const stop = lineEnd(i);
      blank(i, stop);
      i = stop;
    } else if (c === "'" || c === '"' || c === '`') {
      const triple = c !== '`' && text.startsWith(c.repeat(3), i);
      const open = triple ? 3 : 1;
      let k = i + open;
      while (k < text.length) {
        if (text[k] === '\\') k += 2;
        else if (triple ? text.startsWith(c.repeat(3), k) : text[k] === c) break;
        else if (text[k] === '\n' && c !== '`' && !triple) break;
        else k++;
      }
      blank(i + open, Math.min(k, text.length));
      i = text[k] === c ? k + open : k;
    } else if (c === '/' && regexStarts(out, i, text)) {
      const end = regexEnd(text, i);
      if (end < 0) i++;
      else {
        blank(i + 1, end);
        i = end + 1;
      }
    } else i++;
  }
  return out.join('');
}
const count = (text, patterns) => patterns.reduce((n, p) => n + [...text.matchAll(p)].length, 0);

/** What an existing test file checks (REQ-GATE-44): its test names (unnamed ones as `#unnamed`), assertion count, and skip markers. */
export function testShape(text, path = '') {
  const code = masked(text);
  const tests = NAMED_TESTS.flatMap((p) => [...code.matchAll(p)].map((m) => text.slice(...m.indices[2])));
  for (let n = count(code, UNNAMED_TESTS); n > 0; n--) tests.push('#unnamed');
  const lines = text.split('\n').map((t, k) => ({ path, line: k + 1, text: t }));
  return { tests, assertions: count(code, ASSERTIONS), skips: findSkipMarkers(lines).length };
}
