import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { linearHttpClient } from '../src/linear-http.js';
import { flakyTestsOf, flakyTitle, run } from '../src/run.js';
import { BUGGY, FIXTURE_TEST, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const tier = (mode) => ({ provider: 'exec', model: mode, effort: 'high', command: ['node', FAKE, mode] });
const card = () => parseCard('# T-42: fix add\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n');
const FILES = { ...BUGGY, 'test/flaky.test.js': "import assert from 'node:assert';\nassert.ok(true);\n" };
const FAIL_LINE = '✖ test/flaky.test.js:3:1 boom';

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-log-'), 'calls.jsonl');
});

/** A test command that fails its first `n` runs printing `line` (after 50 filler lines), then runs the fixture suite. */
const flakySuite = (n, line = FAIL_LINE) => {
  const counter = join(tmp('keel-flake-'), 'n');
  return (
    `c=$(cat ${counter} 2>/dev/null || echo 0); echo $((c+1)) > ${counter}; ` +
    `if [ "$c" -lt ${n} ]; then i=0; while [ $i -lt 50 ]; do echo "filler $i"; i=$((i+1)); done; echo '${line}'; exit 1; fi; ${FIXTURE_TEST}`
  );
};
const config = (command, over = {}) =>
  fixtureConfig({
    tiers: [tier('good')],
    checks: { test: command },
    testCommand: command,
    learnStart: false,
    linearProject: 'Keel',
    ...over,
  });

/** An in-memory Linear client: issues, created issues, and comments. */
function fakeLinear() {
  let next = 100;
  const c = {
    issues: [],
    created: [],
    comments: [],
    async listIssues(project) {
      return c.issues.filter((i) => i.project === project && !i.closed).map(({ id, title, description }) => ({ id, title, description }));
    },
    async createIssue(sourceId, fields, project) {
      const id = `BUI-${++next}`;
      c.created.push({ id, sourceId, project, ...fields });
      c.issues.push({ id, project, title: fields.title, description: fields.description });
      return id;
    },
    async setDescription(id, description) {
      c.issues.find((i) => i.id === id).description = description;
    },
    async comment(id, body) {
      c.comments.push({ id, body });
    },
    async issueComments(id) {
      return c.comments.filter((x) => x.id === id).map((x) => x.body);
    },
  };
  return c;
}

const inDays = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

async function flakyRun(client, command = flakySuite(1), over = {}) {
  const { dir } = fixtureRepo(FILES);
  const lines = [];
  const r = run({ repo: dir, card: card(), config: config(command, over), linear: client, log: (l) => lines.push(l) });
  await r.flakyWatch;
  return { r, lines };
}

test('REQ-RUN-102 a flaky test stage files one Bug issue per named file, with the quarantine line and the failure tail', async () => {
  const client = fakeLinear();
  const { r, lines } = await flakyRun(client);
  assert.equal(r.pass, true, JSON.stringify(r.receipt?.results, null, 2));
  const stage = r.receipt.results.find((s) => s.name === 'test');
  assert.equal(stage.flaky, true);
  assert.deepEqual(stage.flakyFiles, ['test/flaky.test.js'], 'the gate records the files the first run named');
  assert.equal(client.created.length, 1);
  const [made] = client.created;
  assert.equal(made.title, 'Fix flaky test test/flaky.test.js');
  assert.deepEqual(made.labels, ['Bug']);
  assert.equal(made.priority, 3);
  assert.equal(made.project, 'Keel');
  assert.equal(made.sourceId, null, 'filed in the repo project, not the card issue home');
  const text = client.issues.find((i) => i.id === made.id).description;
  assert.match(text, /^Found by keel flaky-test watch/);
  assert.ok(text.includes('T-42'), text);
  assert.ok(text.includes(r.receipt.head), text);
  assert.ok(
    text.includes(`Quarantine while fixing: \`{ "file": "test/flaky.test.js", "card": "${made.id}", "until": "${inDays(14)}" }\``),
    text,
  );
  assert.ok(text.includes(FAIL_LINE), text);
  assert.ok(text.includes('filler 11'), 'the last 40 lines of the first failure');
  assert.ok(!text.includes('filler 10\n'), 'no more than 40 lines');
  assert.ok(lines.includes(`flaky test/flaky.test.js: filed ${made.id}`), lines.join('\n'));
});

test('REQ-RUN-102 a file flaky again comments on its open issue, counting the times, and files nothing', async () => {
  const client = fakeLinear();
  await flakyRun(client);
  const id = client.created[0].id;
  const second = await flakyRun(client);
  assert.equal(client.created.length, 1, 'nothing new is filed');
  assert.equal(client.comments.length, 1);
  assert.equal(client.comments[0].id, id);
  assert.equal(client.comments[0].body, `flaky again in T-42 on ${second.r.receipt.head.slice(0, 7)} (2 times)`);
  assert.ok(second.lines.includes(`flaky test/flaky.test.js: commented on ${id}`), second.lines.join('\n'));
  await flakyRun(client);
  assert.match(client.comments[1].body, /^flaky again in T-42 on [0-9a-f]{7} \(3 times\)$/);
});

test('REQ-RUN-102 only an open issue with the exact title takes the comment; other comments are not counted', async () => {
  const client = fakeLinear();
  client.issues.push(
    { id: 'BUI-1', project: 'Keel', title: 'Fix flaky test test/flaky.test.js', closed: true },
    { id: 'BUI-2', project: 'Keel', title: 'Fix flaky test test/flaky.test.js.bak' },
    { id: 'BUI-3', project: 'Other', title: 'Fix flaky test test/flaky.test.js' },
  );
  await flakyRun(client);
  assert.equal(client.created.length, 1, 'a closed, a near, or another project issue is not the same issue');
  const id = client.created[0].id;
  await client.comment(id, 'a person looked at it');
  await client.comment(id, 'flaky again in local testing');
  await flakyRun(client);
  assert.match(client.comments.at(-1).body, /\(2 times\)$/);
});

test('REQ-RUN-102 a flaky stage whose output names no test file files nothing', async () => {
  const client = fakeLinear();
  const { r } = await flakyRun(client, flakySuite(1, 'boom'));
  assert.equal(r.pass, true);
  assert.equal(r.receipt.results.find((s) => s.name === 'test').flaky, true);
  assert.equal(client.created.length, 0);
  assert.equal(client.comments.length, 0);
});

test('REQ-RUN-102 a Linear error prints the failed line and the run still passes', async () => {
  const client = fakeLinear();
  client.listIssues = async () => {
    throw new Error('Linear API HTTP 500: down');
  };
  const { r, lines } = await flakyRun(client);
  assert.equal(r.pass, true);
  assert.ok(lines.includes('flaky watch failed: Linear API HTTP 500: down'), lines.join('\n'));
});

test('REQ-RUN-102 without a linearProject, or with no client, nothing is filed', async () => {
  const client = fakeLinear();
  const { r } = await flakyRun(client, flakySuite(1), { linearProject: null });
  assert.equal(r.pass, true);
  assert.equal(r.flakyWatch, undefined);
  assert.equal(client.created.length, 0);
  const none = await flakyRun(null);
  assert.equal(none.r.pass, true);
  assert.equal(none.r.flakyWatch, undefined);
});

test('REQ-RUN-102 a test stage that passes only on the REQ-RUN-34 re-gate files the files the earlier gate named', async () => {
  const client = fakeLinear();
  const { r } = await flakyRun(client, flakySuite(2));
  assert.equal(r.pass, true, JSON.stringify(r.receipt?.results, null, 2));
  assert.equal(r.receipt.results.find((s) => s.name === 'test').flakyFiles, undefined, 'the re-gate passed on its first run');
  assert.equal(client.created.length, 1);
  assert.equal(client.created[0].title, 'Fix flaky test test/flaky.test.js');
  assert.ok(client.issues[0].description.includes(FAIL_LINE), client.issues[0].description);
});

test('REQ-RUN-101 the first failure takes precedence when the re-gate also retries the stage (REQ-RUN-102)', () => {
  const earlier = { name: 'test', files: ['test/a.js'], output: 'first' };
  const stage = { name: 'test', pass: true, flaky: true, flakyFiles: ['test/b.js'], flakyTail: 'later' };
  assert.deepEqual(flakyTestsOf({ head: 'abc', results: [stage] }, earlier), [
    { stage: 'test', file: 'test/a.js', head: 'abc', tail: 'first' },
    { stage: 'test', file: 'test/b.js', head: 'abc', tail: 'later' },
  ]);
});

test('REQ-RUN-102 a long path is cut from its left so the title is 70 characters', () => {
  const file = `test/${'deep/'.repeat(20)}flaky.test.js`;
  const title = flakyTitle(file);
  assert.equal(title.length, 70);
  assert.ok(title.startsWith('Fix flaky test …'), title);
  assert.ok(title.endsWith('/flaky.test.js'), title);
  assert.equal(flakyTitle('test/a.test.js'), 'Fix flaky test test/a.test.js');
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('REQ-RUN-102 the HTTP client reads every page of an issue comments', async () => {
  const saved = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = ['lin', 'api', 'fake'].join('_');
  const pages = [
    { data: { issue: { comments: { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [{ body: 'one' }] } } } },
    { data: { issue: { comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ body: 'two' }] } } } },
  ];
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    sent.push(JSON.parse(opts.body));
    return { ok: true, json: async () => pages[sent.length - 1] };
  };
  try {
    assert.deepEqual(await linearHttpClient().issueComments('BUI-7'), ['one', 'two']);
    assert.equal(sent[0].variables.id, 'BUI-7');
    assert.equal(sent[1].variables.after, 'c1');
  } finally {
    if (saved === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = saved;
  }
});
