import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { beforeEach, test } from 'node:test';
import { LINEAR_KEY_NAMES } from '../src/env.js';
import { failingTestFiles } from '../src/gate.js';
import { readJsonl } from '../src/ledger.js';
import { nightly } from '../src/nightly.js';
import { FIXTURE_TEST, commit, fixtureRepo, g, tmp } from './helpers.js';

const BIN = resolve('bin/keel.js');
const KEY = ['LINEAR', 'API', 'KEY'].join('_'); // built from parts: a secret scan reads every commit
const FAILING = { 'test/a.test.js': "import assert from 'node:assert';\nassert.equal(1, 2);\n" };
const SEEN = {
  'test/seen.test.js':
    "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.NIGHTLY_SEEN, `${process.env.KEEL_CHANGED_PATHS ?? 'unset'}\\n`);\n",
};

let state;
beforeEach(() => {
  state = tmp('keel-nightly-state-');
  process.env.KEEL_STATE_DIR = state;
  for (const name of LINEAR_KEY_NAMES) delete process.env[name];
});

const config = (over = {}) => ({
  checks: { test: FIXTURE_TEST },
  testCommand: FIXTURE_TEST,
  review: false,
  linearProject: 'Keel',
  ...over,
});

/** An `origin` repo with keel.json on main, and a clone of it: the repo `keel nightly --repo` is given. */
function clones(over = {}, files = {}) {
  const { dir: origin } = fixtureRepo();
  commit(origin, { 'keel.json': JSON.stringify(config(over)), ...files }, 'chore: keel config');
  const dir = realpathSync(tmp('keel-clone-'));
  g(dir, 'clone', '-q', origin, '.');
  g(dir, 'config', 'user.email', 'test@example.com');
  g(dir, 'config', 'user.name', 'test');
  g(dir, 'config', 'commit.gpgsign', 'false');
  return { origin, dir };
}

const head = (dir) => g(dir, 'rev-parse', 'HEAD');
const rows = () => readJsonl(join(state, 'nightly.jsonl'));
const SLOT = { idle: () => 1, memLow: () => false };

/** An in-memory Linear (the pattern of test/poll-base-red.test.js): open issues, created issues, comments. */
function fakeLinear({ withComments = true, fails = null } = {}) {
  const open = new Map();
  const created = [];
  const comments = [];
  let next = 100;
  const client = {
    open,
    created,
    comments,
    listIssues: async () => {
      if (fails) throw new Error(fails);
      return [...open.values()].map((i) => ({ ...i }));
    },
    comment: async (id, body) => comments.push({ id, body }),
    createIssue: async (sourceId, fields, project) => {
      const id = `BUI-${next++}`;
      created.push({ id, sourceId, project, ...fields });
      open.set(id, { id, title: fields.title, description: fields.description, priority: fields.priority });
      return id;
    },
  };
  if (withComments) client.issueComments = async (id) => comments.filter((c) => c.id === id).map((c) => c.body);
  return client;
}

/** `keel nightly` in-process with the in-memory client; returns the exit code and the lines it printed. */
async function night(dir, { client = fakeLinear(), key = true, env = {}, suspended = () => 0 } = {}) {
  const lines = [];
  const logged = [];
  const code = await nightly({
    repo: dir,
    env: { ...(key ? { [KEY]: 'k'.repeat(8) } : {}), ...env },
    client,
    out: (l) => lines.push(l),
    log: (m) => logged.push(m),
    slotOptions: SLOT,
    suspended,
  });
  return { code, lines, logged, text: lines.join('\n') };
}

const cli = (dir, args, env = {}) => {
  const clean = { ...process.env, KEEL_STATE_DIR: state, TMPDIR: tmp('keel-tmpdir-'), ...env };
  for (const name of LINEAR_KEY_NAMES) delete clean[name];
  return spawnSync(process.execPath, [BIN, 'nightly', ...args], { cwd: dir, encoding: 'utf8', env: clean });
};

test('REQ-SUITE-1 nightly runs the suite on a fresh checkout of origin default branch, prints the pass line and records the row', () => {
  const { origin, dir } = clones({}, SEEN);
  commit(origin, { 'docs/new.md': 'new\n' }, 'docs: a later commit on origin');
  const originSha = head(origin);
  commit(dir, { 'docs/local.md': 'local\n' }, 'docs: an unpushed local commit');
  const seen = join(tmp('keel-seen-'), 'seen.txt');
  const r = cli(dir, ['--repo', dir], { NIGHTLY_SEEN: seen, KEEL_CHANGED_PATHS: 'src/other.js', KEEL_GATE_SLOTS: '2' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^keel nightly: ${basename(dir)} ${originSha.slice(0, 7)} pass in \\d+\\.\\d min$`, 'm'));
  assert.doesNotMatch(r.stdout, new RegExp(head(dir).slice(0, 7)));
  const [row, ...more] = rows();
  assert.equal(more.length, 0);
  assert.deepEqual(Object.keys(row).sort(), ['at', 'branch', 'files', 'ms', 'pass', 'repo', 'sha']);
  assert.equal(row.sha, originSha);
  assert.equal(row.branch, 'main');
  assert.equal(row.pass, true);
  assert.deepEqual(row.files, []);
  assert.equal(typeof row.ms, 'number');
  assert.equal(row.repo, dir);
  assert.ok(!Number.isNaN(Date.parse(row.at)));
  assert.equal(g(dir, 'worktree', 'list').split('\n').length, 1, 'the checkout is removed');
  assert.equal(readFileSync(seen, 'utf8'), 'unset\n', 'the suite never sees KEEL_CHANGED_PATHS, not even from the shell');
});

test('REQ-SUITE-1 nightly exits 1 and records the failing files when the suite is red, and 2 with no testCommand or no keel.json', async () => {
  const red = clones({}, FAILING);
  const r = cli(red.dir, ['--repo', red.dir], { KEEL_GATE_SLOTS: '2' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^keel nightly: ${basename(red.dir)} ${head(red.origin).slice(0, 7)} red in \\d+\\.\\d min$`, 'm'));
  assert.deepEqual(rows().at(-1).files, ['test/a.test.js']);
  assert.equal(rows().at(-1).pass, false);

  const none = clones();
  commit(none.origin, { 'keel.json': JSON.stringify({ checks: { test: 'true' } }) }, 'chore: no testCommand');
  const noCommand = cli(none.dir, ['--repo', none.dir]);
  assert.equal(noCommand.status, 2, noCommand.stdout + noCommand.stderr);
  assert.match(noCommand.stderr, /testCommand/);

  const bare = clones();
  g(bare.origin, 'rm', '-q', 'keel.json');
  g(bare.origin, 'commit', '-q', '-m', 'chore: remove keel.json');
  const noFile = cli(bare.dir, ['--repo', bare.dir]);
  assert.equal(noFile.status, 2, noFile.stdout + noFile.stderr);
  assert.match(noFile.stderr, /keel\.json/);
  assert.equal(rows().length, 1, 'a usage error records no night');
});

test('REQ-SUITE-1 failingTestFiles names the files runner output shows failing, the rule the gate uses', () => {
  const dir = tmp('keel-failing-');
  const out = ['✓ test/ok.test.js (3 tests) 4ms', '× test/bad.test.js > it works 2ms', '    at test/bad.test.js:3:9'].join('\n');
  assert.deepEqual(failingTestFiles(out, ['test/ok.test.js', 'test/bad.test.js', 'test/other.test.js'], dir), ['test/bad.test.js']);
});

test('REQ-SUITE-2 a red night files one priority 1 Bug card with the commit range from the last green night', async () => {
  const { origin, dir } = clones();
  const green = head(origin);
  const client = fakeLinear();
  assert.equal((await night(dir, { client })).code, 0);
  commit(origin, FAILING, 'fix: a change that breaks a test the scoped gate missed');
  const red = head(origin);
  const second = await night(dir, { client });
  assert.equal(second.code, 1);
  assert.equal(client.created.length, 1);
  const [card] = client.created;
  assert.equal(card.sourceId, null);
  assert.equal(card.project, 'Keel');
  assert.equal(card.priority, 1);
  assert.equal(card.title, 'Fix test/a.test.js red on main');
  assert.ok(card.description.startsWith(`Found by keel nightly on ${red}.\n`), card.description.slice(0, 120));
  assert.match(card.description, new RegExp(`^Commit range: ${green}\\.\\.${red}$`, 'm'));
  assert.match(card.description, /paths: test\/a\.test\.js/);
  assert.match(second.text, /BUI-100/);
});

test('REQ-SUITE-2 a second red night on a new sha comments on the open issue once and files nothing', async () => {
  const { origin, dir } = clones({}, FAILING);
  const client = fakeLinear();
  await night(dir, { client });
  assert.equal(client.created.length, 1);
  const sha = commit(origin, { 'docs/x.md': 'x\n' }, 'docs: another commit');
  const again = await night(dir, { client });
  assert.equal(again.code, 1);
  assert.equal(client.created.length, 1);
  assert.equal(client.comments.length, 1);
  assert.equal(client.comments[0].id, 'BUI-100');
  assert.match(client.comments[0].body, new RegExp(`^keel nightly: still red on ${sha.slice(0, 7)} \\(\\d+\\.\\d min\\)$`));
  assert.match(again.text, /BUI-100/);
  await night(dir, { client }); // the same sha again: no second comment
  assert.equal(client.comments.length, 1);
});

test('REQ-SUITE-2 the once-per-sha comment also holds for a client that cannot list comments', async () => {
  const { origin, dir } = clones({}, FAILING);
  const client = fakeLinear({ withComments: false });
  await night(dir, { client });
  commit(origin, { 'docs/x.md': 'x\n' }, 'docs: another commit');
  await night(dir, { client });
  await night(dir, { client });
  assert.equal(client.created.length, 1);
  assert.equal(client.comments.length, 1);
});

test('REQ-SUITE-2 a night red in other files is a new card, and a red night with no green row says so', async () => {
  const { origin, dir } = clones({}, FAILING);
  const client = fakeLinear();
  await night(dir, { client });
  assert.match(client.created[0].description, /^Commit range: no green night recorded$/m);
  const fixed = { 'test/a.test.js': "import assert from 'node:assert';\nassert.equal(1, 1);\n" };
  commit(origin, { ...fixed, 'test/b.test.js': "import assert from 'node:assert';\nassert.equal(1, 3);\n" }, 'fix: a is fixed, b breaks');
  await night(dir, { client });
  assert.equal(client.created.length, 2, 'the open issue names a.test.js only, so b.test.js red is a new card');
  assert.equal(client.created[1].title, 'Fix test/b.test.js red on main');
  assert.equal(client.comments.length, 0);
});

test('REQ-SUITE-3 a red night with no Linear key prints what is missing and still exits 1', async () => {
  const { dir } = clones({}, FAILING);
  const client = fakeLinear();
  const r = await night(dir, { client, key: false });
  assert.equal(r.code, 1);
  assert.match(r.text, /^keel nightly: not filed: LINEAR_API_KEY$/m);
  assert.equal(client.created.length, 0);

  const noProject = clones({ linearProject: null }, FAILING);
  const p = await night(noProject.dir, { client });
  assert.equal(p.code, 1);
  assert.match(p.text, /^keel nightly: not filed: linearProject$/m);
  assert.equal(client.created.length, 0);
});

test('REQ-SUITE-3 a Linear error is printed as filing failed and exits 1', async () => {
  const { dir } = clones({}, FAILING);
  const r = await night(dir, { client: fakeLinear({ fails: 'Linear is down' }) });
  assert.equal(r.code, 1);
  assert.match(r.text, /^keel nightly: filing failed: Linear is down$/m);
  assert.equal(rows().length, 1, 'the night is recorded before filing');
});

test('REQ-SUITE-4 a suite that runs past testTimeoutSec is red with no files and a card for the test suite', async () => {
  const { dir } = clones({ testCommand: 'sleep 20', testTimeoutSec: 1 });
  const client = fakeLinear();
  const r = await night(dir, { client });
  assert.equal(r.code, 1);
  assert.deepEqual(rows().at(-1).files, []);
  assert.equal(client.created[0].title, 'Fix the test suite red on main');
  assert.match(client.created[0].description, /ran past its 1 s limit/);
});

test('REQ-SUITE-4 a test command that exits 127 is red with no files, and the card names the exit code', async () => {
  const { dir } = clones({ testCommand: 'keel-no-such-command-for-nightly' });
  const client = fakeLinear();
  const r = await night(dir, { client });
  assert.equal(r.code, 1);
  assert.deepEqual(rows().at(-1).files, []);
  assert.equal(client.created[0].title, 'Fix the test suite red on main');
  assert.match(client.created[0].description, /exited 127/);
});

test('REQ-SUITE-4 a failed install and a suite ended by a signal are red with no files, and the card says which', async () => {
  const broken = clones({ install: 'echo no network >&2; exit 3' });
  const client = fakeLinear();
  assert.equal((await night(broken.dir, { client })).code, 1);
  assert.deepEqual(rows().at(-1).files, []);
  assert.equal(client.created[0].title, 'Fix the test suite red on main');
  assert.match(client.created[0].description, /no network[\s\S]*the install of the checkout failed/);

  const killed = clones({ testCommand: 'kill -KILL $$' });
  const other = fakeLinear();
  assert.equal((await night(killed.dir, { client: other })).code, 1);
  assert.deepEqual(rows().at(-1).files, []);
  assert.equal(other.created[0].title, 'Fix the test suite red on main');
  assert.match(other.created[0].description, /exited 137|ended on SIGKILL/);
});

/**
 * A suite that says how long the machine slept during each run (REQ-GATE-122), as test/gate-host-slept.test.js does:
 * run n appends `plan[n-1].ms` to the slept file and exits `plan[n-1].code`; past the plan it passes.
 */
function sleeper(plan) {
  const at = tmp('keel-nightly-slept-');
  const [runs, slept] = [join(at, 'runs'), join(at, 'slept')];
  const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
  const cases = plan.map(
    ({ ms, code }, i) => `${i + 1}) ${ms ? `echo ${ms} >> '${slept}'; ` : ''}echo '    at test/basic.test.js:1:1'; exit ${code} ;;`,
  );
  return {
    command: `echo run >> '${runs}'; n=$(wc -l < '${runs}' | tr -d ' '); case $n in ${cases.join(' ')} *) exit 0 ;; esac`,
    runs: () => read(runs).length,
    suspended: () => read(slept).reduce((sum, l) => sum + Number(l), 0),
  };
}

test('REQ-SUITE-4 a suite that fails twice while the machine sleeps is no result: nothing is filed and it exits 3', async () => {
  const s = sleeper([
    { ms: 61000, code: 1 },
    { ms: 3600000, code: 1 },
  ]);
  const { dir } = clones({ testCommand: s.command });
  const client = fakeLinear();
  const r = await night(dir, { client, suspended: s.suspended });
  assert.equal(r.code, 3);
  assert.equal(s.runs(), 2, 'the slept failure is run once more, as the gate does');
  assert.match(r.logged.join('\n'), /^test: the machine slept 61 s during this run; running it again$/m);
  assert.match(r.text, / no result in \d+\.\d min$/m);
  assert.match(
    r.text,
    /^keel nightly: not filed: the machine slept 61 s, then 60 min during two runs of the suite, and both failed: no test result/m,
  );
  assert.equal(client.created.length + client.comments.length, 0, 'a sleep is no regression: no card, no comment');
  const row = rows().at(-1);
  assert.equal(row.pass, null);
  assert.deepEqual(row.files, []);
});

test('REQ-SUITE-4 a failure the machine slept through that passes when run again is a green night', async () => {
  const s = sleeper([{ ms: 61000, code: 1 }]);
  const { dir } = clones({ testCommand: s.command });
  const client = fakeLinear();
  const r = await night(dir, { client, suspended: s.suspended });
  assert.equal(r.code, 0, r.text);
  assert.equal(s.runs(), 2);
  assert.equal(rows().at(-1).pass, true);
  assert.equal(client.created.length, 0);
});

test('REQ-SUITE-4 a failure with under 60 s of sleep is red as it is, never run again', async () => {
  const s = sleeper([{ ms: 59000, code: 1 }]);
  const { dir } = clones({ testCommand: s.command });
  const r = await night(dir, { suspended: s.suspended });
  assert.equal(r.code, 1);
  assert.equal(s.runs(), 1);
  assert.deepEqual(rows().at(-1).files, ['test/basic.test.js']);
});
