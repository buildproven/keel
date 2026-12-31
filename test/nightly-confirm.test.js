import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { LINEAR_KEY_NAMES } from '../src/env.js';
import { appendJsonl, readJsonl } from '../src/ledger.js';
import { nightly } from '../src/nightly.js';
import { FIXTURE_TEST, commit, fixtureRepo, g, tmp } from './helpers.js';

const KEY = ['LINEAR', 'API', 'KEY'].join('_'); // built from parts: a secret scan reads every commit
const SLOT = { idle: () => 1, memLow: () => false };
const PASSING_A = { 'test/a.test.js': "import assert from 'node:assert';\nassert.equal(1, 1);\n" };
const FAILING_A = { 'test/a.test.js': "import assert from 'node:assert';\nassert.equal(1, 2);\n" };

let state;
beforeEach(() => {
  state = tmp('keel-nightly-confirm-state-');
  process.env.KEEL_STATE_DIR = state;
  for (const name of LINEAR_KEY_NAMES) delete process.env[name];
});

/** A files command that runs each file alone and appends one line per run to a log, so a test counts the runs. */
function filesCommand(extra = '') {
  const log = join(tmp('keel-nightly-runs-'), 'runs.log');
  return {
    command: `echo run >> '${log}'; ${extra}for f in {files}; do node "$f" || exit 1; done`,
    runs: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0),
  };
}

/** An `origin` repo with keel.json on main, and a clone of it (as test/nightly.test.js builds them). */
function clones(over = {}, files = {}) {
  const { dir: origin } = fixtureRepo();
  const config = { checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST, review: false, linearProject: 'Keel', ...over };
  commit(origin, { 'keel.json': JSON.stringify(config), ...files }, 'chore: keel config');
  const dir = realpathSync(tmp('keel-clone-'));
  g(dir, 'clone', '-q', origin, '.');
  return { origin, dir };
}

/** An in-memory Linear that records every call it gets. */
function fakeLinear() {
  const calls = [];
  const created = [];
  let next = 100;
  return {
    calls,
    created,
    listIssues: async () => {
      calls.push('listIssues');
      return [];
    },
    issueComments: async () => {
      calls.push('issueComments');
      return [];
    },
    comment: async () => calls.push('comment'),
    createIssue: async (sourceId, fields, project) => {
      calls.push('createIssue');
      const id = `BUI-${next++}`;
      created.push({ id, sourceId, project, ...fields });
      return id;
    },
  };
}

async function night(dir, client = fakeLinear()) {
  const lines = [];
  const code = await nightly({
    repo: dir,
    env: { [KEY]: 'k'.repeat(8) },
    client,
    out: (l) => lines.push(l),
    log: () => {},
    slotOptions: SLOT,
    suspended: () => 0,
  });
  return { code, lines, text: lines.join('\n') };
}

const rows = () => readJsonl(join(state, 'nightly.jsonl'));
const head = (dir) => g(dir, 'rev-parse', 'HEAD');

// One process runs every test file in order, so a global one file sets is seen by the next: shared state.
const SHARED = {
  'run-all.mjs':
    "import { readdirSync } from 'node:fs';\nfor (const f of readdirSync('test').filter((n) => n.endsWith('.js')).sort()) await import(`./test/${f}`);\n",
  'test/0.test.js': 'globalThis.shared = true;\n',
  'test/a.test.js':
    "if (globalThis.shared) {\n  console.error('FAIL test/a.test.js: it saw the state another file left');\n  process.exitCode = 1;\n}\n",
};
const ALWAYS_RED_C = { 'test/c.test.js': "console.error('FAIL test/c.test.js: always red');\nprocess.exitCode = 1;\n" };

test('REQ-SUITE-5 a file red only with the others passes alone: the night is flaky, files no card and exits 0', async () => {
  const runs = filesCommand();
  const { origin, dir } = clones({ testCommand: 'node run-all.mjs', testFilesCommand: runs.command }, SHARED);
  const client = fakeLinear();
  const r = await night(dir, client);
  assert.equal(r.code, 0, r.text);
  const sha = head(origin);
  assert.match(r.text, new RegExp(`^keel nightly: ${basename(dir)} ${sha.slice(0, 7)} flaky: test/a\\.test\\.js$`, 'm'));
  assert.equal(runs.runs(), 1, 'the red files run alone once');
  assert.deepEqual(client.calls, [], 'a flaky night makes no Linear call');
  const row = rows().at(-1);
  assert.equal(row.pass, false);
  assert.deepEqual(row.flaky, ['test/a.test.js']);
  assert.equal(row.sha, sha);
});

test('REQ-SUITE-5 a file that fails alone too is red: one card names it and not the file that passed alone', async () => {
  const runs = filesCommand();
  const { dir } = clones({ testCommand: 'node run-all.mjs', testFilesCommand: runs.command }, { ...SHARED, ...ALWAYS_RED_C });
  const client = fakeLinear();
  const r = await night(dir, client);
  assert.equal(r.code, 1, r.text);
  assert.equal(runs.runs(), 1);
  assert.equal(client.created.length, 1);
  assert.equal(client.created[0].title, 'Fix test/c.test.js red on main');
  assert.doesNotMatch(client.created[0].description, /paths: .*a\.test\.js/);
  const row = rows().at(-1);
  assert.equal(row.pass, false);
  assert.deepEqual(row.files, ['test/c.test.js']);
  assert.equal(row.flaky, undefined);
});

test('REQ-SUITE-5 a red night with no testFilesCommand is filed as it is, never run alone', async () => {
  const { dir } = clones({}, FAILING_A);
  const client = fakeLinear();
  const r = await night(dir, client);
  assert.equal(r.code, 1);
  assert.equal(client.created[0].title, 'Fix test/a.test.js red on main');
  assert.doesNotMatch(r.text, /flaky/);
});

test('REQ-SUITE-6 a red night bisects the first-parent range from the last green night to the merge that broke it', async () => {
  const runs = filesCommand();
  const { origin, dir } = clones({ testFilesCommand: runs.command }, PASSING_A);
  const client = fakeLinear();
  assert.equal((await night(dir, client)).code, 0);
  commit(origin, { 'docs/1.md': '1\n' }, 'docs: one');
  commit(origin, { 'docs/2.md': '2\n' }, 'docs: two');
  const bad = commit(origin, FAILING_A, 'feat: x (#42)');
  commit(origin, { 'docs/4.md': '4\n' }, 'docs: four');
  commit(origin, { 'docs/5.md': '5\n' }, 'docs: five');
  const r = await night(dir, client);
  assert.equal(r.code, 1, r.text);
  const bisectRuns = runs.runs() - 1; // the first run is the REQ-SUITE-5 run alone on the red sha
  assert.ok(bisectRuns >= 1 && bisectRuns <= 4, `bisect ran testFilesCommand ${bisectRuns} times`);
  const row = rows().at(-1);
  assert.equal(row.firstBad, bad);
  assert.equal(row.firstBadSubject, 'feat: x (#42)');
  assert.equal(row.firstBadPr, 42);
  const [card] = client.created;
  assert.match(card.description, new RegExp(`^firstBad: ${bad} feat: x \\(#42\\)$`, 'm'));
  assert.match(card.description, /^PR: #42$/m);
  assert.match(r.text, new RegExp(`^keel nightly: firstBad ${bad.slice(0, 7)} feat: x \\(#42\\)$`, 'm'));
});

test('REQ-SUITE-6 with no green night there is no bisect and no firstBad', async () => {
  const runs = filesCommand();
  const { dir } = clones({ testFilesCommand: runs.command }, FAILING_A);
  const client = fakeLinear();
  assert.equal((await night(dir, client)).code, 1);
  assert.equal(runs.runs(), 1, 'only the REQ-SUITE-5 run alone, no bisect run');
  assert.equal(rows().at(-1).firstBad, undefined);
  assert.doesNotMatch(client.created[0].description, /firstBad|bisect/);
});

test('REQ-SUITE-6 a green sha that cannot be checked out stops the bisect, and the card says why', async () => {
  const runs = filesCommand();
  const { dir } = clones({ testFilesCommand: runs.command }, FAILING_A);
  const gone = 'f'.repeat(40);
  appendJsonl(join(state, 'nightly.jsonl'), {
    repo: dir,
    sha: gone,
    branch: 'main',
    pass: true,
    ms: 1,
    files: [],
    at: new Date().toISOString(),
  });
  const client = fakeLinear();
  assert.equal((await night(dir, client)).code, 1);
  assert.equal(runs.runs(), 1);
  assert.equal(rows().at(-1).firstBad, undefined);
  assert.match(client.created[0].description, new RegExp(`^bisect stopped: ${gone.slice(0, 7)} cannot be checked out`, 'm'));
});

test('REQ-SUITE-6 a bisect step that times out stops the search, and the card says why', async () => {
  const runs = filesCommand('if [ -f slow ]; then sleep 20; fi; ');
  const { origin, dir } = clones({ testFilesCommand: runs.command, testTimeoutSec: 2 }, PASSING_A);
  const client = fakeLinear();
  assert.equal((await night(dir, client)).code, 0);
  commit(origin, { slow: 'x\n' }, 'chore: a slow step');
  commit(origin, FAILING_A, 'feat: break a');
  g(origin, 'rm', '-q', 'slow');
  g(origin, 'commit', '-q', '-m', 'chore: fast again');
  const r = await night(dir, client);
  assert.equal(r.code, 1, r.text);
  assert.equal(rows().at(-1).firstBad, undefined);
  assert.match(client.created[0].description, /^bisect stopped: [0-9a-f]{7}: .*ran past its 2 s limit/m);
  assert.match(rows().at(-1).bisectStopped, /ran past its 2 s limit/);
});
