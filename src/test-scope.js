/**
 * The test scope of a change, from git alone (REQ-GATE-103, REQ-GATE-104; DESIGN §6.7): the full suite when a trigger
 * holds, else the test files the change affects. A pure decision: it reads the repo and runs nothing. The reference scan
 * is a language preset that reads JS/TS/JSON/shell text only; any other code file is a full-suite trigger.
 */
import { spawnSync } from 'node:child_process';
import { posix } from 'node:path';
import { git, showFile } from './git.js';
import { RUNNABLE_TEST, globMatches } from './glob.js';
import { fold, locksAny, matchesAny, scriptPaths, scriptWalk } from './scan.js';

// Files whose text the scan reads for references (REQ-GATE-104); a relative specifier tries these as extensions.
const SCANNED = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.json', '.sh'];
// Code the preset cannot read, so it cannot tell which tests reach it (REQ-GATE-103 `no-dependency-info`).
const UNREAD = new Set('py go rs rb java kt kts cs php swift c cc cpp h hpp scala ex exs'.split(' '));
const DOC_EXT = new Set(['.md', '.mdx', '.txt', '.rst']);
// A name shorter than this is too common to read as a reference (`a.js`, `x.sh`).
const MIN_NAME = 5;
// `import x from 's'`, `export { x } from 's'`, `import 's'`, `require('s')`, `import('s')`.
const SPECIFIERS = [
  /\bfrom\s*(['"])([^'"\n]+)\1/g,
  /\bimport\s*(['"])([^'"\n]+)\1/g,
  /\b(?:require|import)\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g,
];
// The same commands as `gateCommands` (src/gate.js), whose runner files REQ-GATE-4 locks; gate.js will import this
// module, so it is not imported here.
const gateCommands = (config) =>
  [...Object.values(config.checks ?? {}), config.testCommand, config.testFilesCommand, config.heldOutCommand].filter(Boolean);

const isDoc = (path) => {
  const name = posix.basename(path);
  return DOC_EXT.has(posix.extname(name).toLowerCase()) || name.startsWith('LICENSE') || name.startsWith('CHANGELOG');
};
const extOf = (path) => posix.extname(path).slice(1).toLowerCase();

/**
 * True when shell text runs more than one command: `&&`, `||`, `;`, or a newline outside quotes (REQ-GATE-103). A
 * backslash escapes the next character outside single quotes.
 */
export function chainsCommands(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null;
    } else if (c === '\\') i++;
    else if (quote === '"') {
      if (c === '"') quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === ';' || c === '\n' || ((c === '&' || c === '|') && text[i + 1] === c)) return true;
  }
  return false;
}

/** The first text that chains commands: the test command, or a package.json script on base it runs; else null (REQ-GATE-103). */
function chainedTestCommand({ repo, base, config }) {
  const pkg = showFile(base, 'package.json', repo);
  const scripts = pkg === null ? {} : (JSON.parse(pkg).scripts ?? {});
  return scriptWalk(scripts, [config.testCommand]).texts.find(chainsCommands) ?? null;
}

/**
 * The scope that the repo's `keel.json` on `base` sets before any change is read (REQ-GATE-103, REQ-CLI-28):
 * `{ mode: 'full', trigger }` for the `config`, `no-files-command`, or `chained-test-command` trigger (that one also has
 * `command`, the chained text), else `{ mode: 'runner' }` with `testScope` "runner", else `{ mode: 'affected' }`.
 */
export function repoScope({ repo, base, config }) {
  if (config.testScope === 'full') return { mode: 'full', trigger: 'config' };
  if (config.testFilesCommand === null) return { mode: 'full', trigger: 'no-files-command' };
  const command = config.testScope === null ? chainedTestCommand({ repo, base, config }) : null;
  if (command !== null) return { mode: 'full', trigger: 'chained-test-command', command };
  return { mode: config.testScope === 'runner' ? 'runner' : 'affected' };
}

/**
 * Every blob on `ref` with its text for the files the scan reads: [{ path, text }], text null for the others. One
 * `git ls-tree` and one `git cat-file --batch`, not a process per file.
 */
function treeTexts(ref, repo) {
  const entries = git(['ls-tree', '-r', '-z', ref], repo)
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      const [mode, type, sha] = line.slice(0, tab).split(' ');
      return { mode, type, sha, path: line.slice(tab + 1) };
    })
    .filter((e) => e.type === 'blob');
  const read = entries.filter((e) => e.mode !== '120000' && SCANNED.includes(posix.extname(e.path)));
  const texts = new Map();
  if (read.length) {
    const r = spawnSync('git', ['cat-file', '--batch'], {
      cwd: repo,
      input: read.map((e) => e.sha).join('\n') + '\n',
      maxBuffer: 1024 * 1024 * 1024,
    });
    if (r.error || r.status !== 0) throw new Error(`git cat-file --batch failed: ${r.error?.message ?? r.stderr.toString().trim()}`);
    const out = r.stdout;
    let at = 0;
    for (const e of read) {
      const nl = out.indexOf(0x0a, at);
      const size = Number(out.toString('latin1', at, nl).split(' ')[2]);
      texts.set(e.path, out.toString('utf8', nl + 1, nl + 1 + size));
      at = nl + 1 + size + 1;
    }
  }
  return entries.map((e) => ({ path: e.path, text: texts.get(e.path) ?? null }));
}

/** The path with the extension of its last segment dropped (`src/lib/x.ts` → `src/lib/x`). */
const stem = (path) => path.slice(0, path.length - posix.extname(path).length);

/** Every `/`-bounded suffix of `path`, itself included (`a/b/c` → `a/b/c`, `b/c`, `c`). */
const suffixes = (path) => path.split('/').map((_, i, parts) => parts.slice(i).join('/'));

/**
 * The reference graph on base (REQ-GATE-104): for each scanned file, the paths its text references. `known` is the set
 * a reference may resolve to: the tracked files on base and the changed paths.
 */
function references(files, known, changed) {
  const bySuffix = new Map();
  for (const path of known)
    for (const key of new Set([...suffixes(stem(path)), ...suffixes(path)])) {
      if (!bySuffix.has(key)) bySuffix.set(key, []);
      bySuffix.get(key).push(path);
    }
  const names = new Map();
  for (const path of changed) {
    const name = posix.basename(path);
    if (name.length < MIN_NAME) continue;
    if (!names.has(name)) names.set(name, []);
    names.get(name).push(path);
  }
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mention = names.size
    ? new RegExp(
        `(?<![\\w.-])(?:${[...names.keys()]
          .sort((a, b) => b.length - a.length)
          .map(escape)
          .join('|')})(?![\\w.-])`,
        'g',
      )
    : null;
  const edges = new Map();
  for (const { path, text } of files) {
    if (text === null) continue;
    const out = new Set();
    for (const re of SPECIFIERS) for (const m of text.matchAll(re)) for (const p of resolve(path, m[2], known, bySuffix)) out.add(p);
    if (mention) for (const [name] of text.matchAll(mention)) for (const p of names.get(name)) out.add(p);
    edges.set(path, out);
  }
  return edges;
}

/** The paths a specifier in `from` names: a relative one resolved against its folder, else by tracked-path suffix. */
function resolve(from, spec, known, bySuffix) {
  if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) {
    const target = posix.normalize(posix.join(posix.dirname(from), spec));
    if (target === '..' || target.startsWith('../')) return [];
    const tries = [target, ...SCANNED.map((e) => target + e), ...SCANNED.map((e) => `${target}/index${e}`)];
    const hit = tries.find((p) => known.has(p));
    return hit ? [hit] : [];
  }
  const parts = spec.split('/');
  // An alias root (`@/lib/x`, `~/lib/x`, `#lib/x`) is the project's, not a path: drop it and match what follows.
  const rest = parts[0] === '@' || parts[0] === '~' || parts[0].startsWith('#') ? parts.slice(1) : parts;
  const key = rest.join('/');
  return key ? (bySuffix.get(key) ?? []) : [];
}

/**
 * The base test files that reach each changed path: a test reaches a path when it, or any file it reaches, references
 * the path (REQ-GATE-104). Returns a Map of changed path to the set of tests.
 */
function reachingTests(edges, tests, changed) {
  const reverse = new Map();
  for (const [from, tos] of edges)
    for (const to of tos) {
      if (!reverse.has(to)) reverse.set(to, []);
      reverse.get(to).push(from);
    }
  const reached = new Map();
  for (const path of changed) {
    const seen = new Set([path]);
    const queue = [path];
    while (queue.length)
      for (const from of reverse.get(queue.shift()) ?? [])
        if (!seen.has(from)) {
          seen.add(from);
          queue.push(from);
        }
    reached.set(path, new Set([...seen].filter((p) => tests.has(p))));
  }
  return reached;
}

/**
 * The test scope of a change (REQ-GATE-103): `{ mode: 'full', trigger, path? }` for the first trigger that holds, else
 * `{ mode: 'runner', paths }` with `testScope` "runner", else `{ mode: 'affected', files }` (REQ-GATE-104). `ctx` is
 * the gate's: `repo`, `from` (the merge base), `base`, `head`, `config` (read at base), `card`, and `changed`
 * (`changedFiles(from, head, repo)`). Card text other than its `testScope` field never changes the result.
 */
export function testScope(ctx) {
  const { repo, from, base, head, config, card, changed } = ctx;
  const full = (trigger, path) => ({ mode: 'full', trigger, ...(path === undefined ? {} : { path }) });
  const set = repoScope(ctx);
  if (set.mode === 'full') return full(set.trigger);
  if (card?.testScope === 'full') return full('card');
  // changedFiles reads a rename as a delete and an add, so both sides count.
  if (changed.length > config.fullSuiteOverFiles) return full('too-many-paths');
  const paths = changed.map((f) => f.path);
  const runners = new Set([from, base].flatMap((ref) => scriptPaths(showFile(ref, 'package.json', repo), gateCommands(config))).map(fold));
  const isTestGlob = (p) => matchesAny(p, config.testGlobs);
  const runnable = (p) => isTestGlob(p) && RUNNABLE_TEST.test(p);
  const pathTriggers = [
    ['full-suite-path', (p) => locksAny(p, config.fullSuitePaths)],
    ['verification-path', (p) => locksAny(p, config.verificationPaths)],
    ['runner-file', (p) => runners.has(fold(p))],
    ['test-support', (p) => isTestGlob(p) && !RUNNABLE_TEST.test(p)],
    ['no-dependency-info', (p) => UNREAD.has(extOf(p))],
  ];
  for (const [trigger, holds] of pathTriggers) {
    const path = paths.find(holds);
    if (path !== undefined) return full(trigger, path);
  }
  // Deleted test files are left out: they no longer run, so they reach nothing.
  const deleted = new Set(changed.filter((f) => f.status === 'D').map((f) => f.path));
  const files = treeTexts(base, repo);
  const tests = new Set(files.map((f) => f.path).filter((p) => runnable(p) && !deleted.has(p)));
  const known = new Set([...files.map((f) => f.path), ...paths]);
  const reached = reachingTests(references(files, known, paths), tests, paths);
  const untested = paths.find((p) => !runnable(p) && !isDoc(p) && !reached.get(p).size);
  if (untested !== undefined) return full('untested', untested);
  if (config.testScope === 'runner') return { mode: 'runner', paths: changed.length };
  const headFiles = config.regressionTests.length
    ? git(['ls-tree', '-r', '-z', '--name-only', head], repo).split('\0').filter(Boolean)
    : [];
  const scoped = new Set([
    ...changed.filter((f) => f.status !== 'D' && runnable(f.path)).map((f) => f.path),
    ...[...reached.values()].flatMap((s) => [...s]),
    ...headFiles.filter((p) => config.regressionTests.some((g) => globMatches(p, g))),
  ]);
  return { mode: 'affected', files: [...scoped].sort() };
}
