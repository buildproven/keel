import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCard } from '../src/config.js';
import { poll } from '../src/poll.js';
import { run } from '../src/run.js';
import { fixtureConfig, fixtureRepo, g, tmp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-worker.js', import.meta.url));
const builder = { provider: 'exec', family: 'claude', model: 'builder', effort: 'low', command: ['node', FAKE, 'good'] };
const reviewer = {
  provider: 'exec',
  family: 'codex',
  model: 'reviewer',
  effort: 'high',
  command: ['node', '-e', "require('fs').readFileSync(0); console.log('VERDICT: pass')"],
};
const card = (id = 'POL-1') =>
  parseCard(`# ${id}: respect project policy\nkind: bug\nsize: S\n\n## Requirements\n- REQ-ADD-1: add shall sum.\n`);
const issue = (id = 'BUI-1') => ({
  id,
  title: 'respect project policy',
  description: '## Requirements\n- REQ-ADD-1: add shall sum.',
  priority: 1,
  createdAt: '2026-12-03',
  labels: ['Bug'],
  estimate: 1,
});

let oldPath;
let ghLog;

beforeEach(() => {
  process.env.KEEL_STATE_DIR = tmp('keel-policy-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-policy-worker-'), 'calls.jsonl');
  delete process.env.KEEL_PROJECT_POLICY_FILE;
  oldPath = process.env.PATH;
  const bin = tmp('keel-policy-bin-');
  ghLog = join(bin, 'calls.jsonl');
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.exit(1);\n`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  process.env.PATH = `${bin}:${oldPath}`;
});

afterEach(() => {
  process.env.PATH = oldPath;
  delete process.env.KEEL_PROJECT_POLICY_FILE;
});

function repoWithOrigin(remote = 'git@github.com:Example/Widget.git') {
  const { dir } = fixtureRepo();
  g(dir, 'remote', 'add', 'origin', remote);
  return dir;
}

function setPolicy(records, path = join(tmp('keel-policy-'), 'projects.json')) {
  writeFileSync(path, JSON.stringify(records));
  process.env.KEEL_PROJECT_POLICY_FILE = path;
  return path;
}

function setInvalidPolicy(text) {
  const path = join(tmp('keel-policy-'), 'projects.json');
  writeFileSync(path, text);
  process.env.KEEL_PROJECT_POLICY_FILE = path;
}

function workerCalls() {
  return existsSync(process.env.KEEL_FAKE_LOG) ? readFileSync(process.env.KEEL_FAKE_LOG, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function ghCalls() {
  return existsSync(ghLog)
    ? readFileSync(ghLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

function clientFor(issues = [issue()]) {
  const calls = [];
  return {
    calls,
    listIssues: async () => (calls.push('list'), issues),
    stateType: async () => (calls.push('state'), 'started'),
    comment: async () => calls.push('comment'),
    review: async () => calls.push('review'),
  };
}

test('REQ-POLICY-1 parked and archived projects stop direct runs and polls; permitted projects build', async () => {
  for (const mode of ['parked', 'archived']) {
    const direct = repoWithOrigin();
    setPolicy([{ url: 'https://github.com/example/widget', mode }]);
    assert.throws(
      () => run({ repo: direct, card: card(`POL-${mode}`), config: fixtureConfig({ tiers: [builder] }) }),
      new RegExp(`project policy.*${mode}`),
    );
    assert.deepEqual(workerCalls(), [], `${mode}: no worker started`);

    const autonomous = repoWithOrigin();
    const client = clientFor();
    await assert.rejects(
      poll({
        repo: autonomous,
        project: 'p',
        client,
        config: fixtureConfig(),
        merge: true,
        runFn: () => assert.fail('a denied poll cannot start a builder'),
        gateFn: () => assert.fail('a denied poll cannot gate a dependency'),
      }),
      new RegExp(`project policy.*${mode}`),
    );
    assert.deepEqual(client.calls, [], `${mode}: Linear was not mutated or read`);
    assert.deepEqual(ghCalls(), [], `${mode}: no conflict rebuild or merge action started`);
  }

  const direct = repoWithOrigin();
  setPolicy([{ url: 'ssh://git@github.com/example/widget.git', mode: 'maintain' }]);
  const built = run({ repo: direct, card: card('POL-allowed'), config: fixtureConfig({ tiers: [builder] }) });
  assert.equal(built.pass, true, built.failure);

  const autonomous = repoWithOrigin();
  const client = clientFor();
  let polls = 0;
  const results = await poll({
    repo: autonomous,
    project: 'p',
    client,
    config: fixtureConfig(),
    gateFn: null,
    runFn: () => {
      polls += 1;
      return { pass: true, tier: 0, attempt: 1, branch: 'keel/BUI-1', worktree: '/tmp/policy-test' };
    },
  });
  assert.equal(polls, 1);
  assert.equal(results.find((result) => result.issue === 'BUI-1')?.outcome, 'inReview');
});

test('REQ-POLICY-2 unavailable, malformed, unknown, or unmatched policies fail closed before mutation', async () => {
  const cases = [
    {
      name: 'missing file',
      configure: () => {
        process.env.KEEL_PROJECT_POLICY_FILE = join(tmp('keel-policy-missing-'), 'absent.json');
      },
      error: /cannot read project policy/,
    },
    { name: 'malformed JSON', configure: () => setInvalidPolicy('{'), error: /valid JSON array/ },
    {
      name: 'not an array',
      configure: () => setPolicy({ url: 'https://github.com/example/widget', mode: 'maintain' }),
      error: /JSON array/,
    },
    {
      name: 'unknown mode',
      configure: () => setPolicy([{ url: 'https://github.com/example/widget', mode: 'sleeping' }]),
      error: /unknown mode.*sleeping/,
    },
    {
      name: 'missing identity',
      configure: () => setPolicy([{ url: 'https://github.com/example/other', mode: 'maintain' }]),
      error: /has no entry for.*example\/widget/,
    },
    {
      name: 'record without URL',
      configure: () => setPolicy([{ mode: 'maintain' }]),
      error: /record 1.*url/,
    },
    {
      name: 'invalid URL',
      configure: () => setPolicy([{ url: 'https://', mode: 'maintain' }]),
      error: /remote URL.*invalid/,
    },
    {
      name: 'duplicate identity',
      configure: () =>
        setPolicy([
          { url: 'git@github.com:example/widget.git', mode: 'maintain' },
          { url: 'https://github.com/example/widget', mode: 'finish' },
        ]),
      error: /duplicate entries.*example\/widget/,
    },
  ];
  for (const entry of cases) {
    process.env.KEEL_STATE_DIR = tmp('keel-policy-state-');
    process.env.KEEL_FAKE_LOG = join(tmp('keel-policy-worker-'), 'calls.jsonl');
    const repo = repoWithOrigin();
    entry.configure();
    assert.throws(
      () => run({ repo, card: card(`POL-${entry.name.replaceAll(' ', '-')}`), config: fixtureConfig({ tiers: [builder] }) }),
      entry.error,
      entry.name,
    );
    assert.deepEqual(workerCalls(), [], `${entry.name}: no worker started`);

    const autonomous = repoWithOrigin();
    const client = clientFor();
    await assert.rejects(
      poll({
        repo: autonomous,
        project: 'p',
        client,
        config: fixtureConfig(),
        merge: true,
        runFn: () => assert.fail('an invalid policy cannot start a builder'),
        gateFn: () => assert.fail('an invalid policy cannot gate a dependency'),
      }),
      entry.error,
      `${entry.name} poll`,
    );
    assert.deepEqual(client.calls, [], `${entry.name}: poll stopped before Linear`);
  }

  const noRemote = fixtureRepo().dir;
  setPolicy([{ url: 'https://github.com/example/widget', mode: 'maintain' }]);
  assert.throws(
    () => run({ repo: noRemote, card: card('POL-no-origin'), config: fixtureConfig({ tiers: [builder] }) }),
    /cannot resolve repository identity.*origin/,
  );
  assert.deepEqual(workerCalls(), []);
  await assert.rejects(
    poll({
      repo: fixtureRepo().dir,
      project: 'p',
      client: clientFor(),
      config: fixtureConfig(),
      runFn: () => assert.fail('a repository without an identity cannot build'),
    }),
    /cannot resolve repository identity.*origin/,
  );
});

test('REQ-POLICY-3 without a configured policy, direct runs and polls keep their existing behavior', async () => {
  const direct = fixtureRepo().dir;
  const built = run({ repo: direct, card: card('POL-legacy'), config: fixtureConfig({ tiers: [builder] }) });
  assert.equal(built.pass, true, built.failure);

  const autonomous = fixtureRepo().dir;
  const client = clientFor();
  let polls = 0;
  const results = await poll({
    repo: autonomous,
    project: 'p',
    client,
    config: fixtureConfig(),
    gateFn: null,
    runFn: () => {
      polls += 1;
      return { pass: true, tier: 0, attempt: 1, branch: 'keel/BUI-1', worktree: '/tmp/policy-legacy' };
    },
  });
  assert.equal(polls, 1);
  assert.equal(results.find((result) => result.issue === 'BUI-1')?.outcome, 'inReview');
});

test('REQ-POLICY-4 a policy made restrictive during a build refuses pull request creation and auto-merge', () => {
  const remote = tmp('keel-policy-remote-');
  g(remote, 'init', '-q', '--bare');

  const prRepo = repoWithOrigin(remote);
  const prPolicy = setPolicy([{ url: remote, mode: 'maintain' }]);
  const changingWorker = join(tmp('keel-policy-worker-'), 'worker.mjs');
  writeFileSync(
    changingWorker,
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
readFileSync(0, 'utf8');
writeFileSync('src/add.js', 'export const add = (a, b) => a + b;\\n');
mkdirSync('test', { recursive: true });
writeFileSync('test/add.test.js', "import assert from 'node:assert';\\nimport { add } from '../src/add.js';\\nassert.strictEqual(add(2, 3), 5);\\n");
writeFileSync(${JSON.stringify(prPolicy)}, JSON.stringify([{ url: ${JSON.stringify(remote)}, mode: 'parked' }]));
console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0 } }));
`,
  );
  const changing = {
    provider: 'exec',
    family: 'claude',
    model: 'changing-builder',
    effort: 'low',
    command: ['node', changingWorker],
  };
  assert.throws(
    () => run({ repo: prRepo, card: card('POL-4'), config: fixtureConfig({ tiers: [changing] }), pr: true }),
    /project policy.*parked.*pull request/,
  );
  assert.equal(
    ghCalls().some((args) => args[0] === 'api' && args.includes('--method') && args.includes('POST')),
    false,
    'the gate status was not posted',
  );
  assert.equal(
    ghCalls().some((args) => args[0] === 'pr' && args[1] === 'create'),
    false,
    'the pull request was not opened',
  );

  process.env.KEEL_STATE_DIR = tmp('keel-policy-state-');
  process.env.KEEL_FAKE_LOG = join(tmp('keel-policy-worker-'), 'calls.jsonl');
  const mergeRepo = repoWithOrigin(remote);
  const mergePolicy = setPolicy([{ url: remote, mode: 'maintain' }]);
  const bin = tmp('keel-policy-merge-bin-');
  ghLog = join(bin, 'calls.jsonl');
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'api') { console.log('1'); process.exit(0); }
if (args[0] === 'pr' && args[1] === 'create') {
  fs.writeFileSync(${JSON.stringify(mergePolicy)}, JSON.stringify([{ url: ${JSON.stringify(remote)}, mode: 'parked' }]));
  console.log('https://example.test/pr/1');
  process.exit(0);
}
process.exit(0);
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  process.env.PATH = `${bin}:${oldPath}`;
  const result = run({
    repo: mergeRepo,
    card: card('POL-5'),
    config: fixtureConfig({ review: true, tiers: [builder, reviewer] }),
    pr: true,
    merge: true,
  });
  assert.equal(result.pass, true, result.failure);
  assert.equal(result.pr.ok, true, result.pr.out);
  assert.equal(result.merge.state, 'off');
  assert.match(result.merge.reason, /project policy.*parked.*auto-merge/);
  assert.equal(
    ghCalls().some((args) => args[0] === 'pr' && args[1] === 'merge'),
    false,
    'auto-merge was not enabled',
  );
  const edit = ghCalls().find((args) => args[0] === 'pr' && args[1] === 'edit');
  assert.ok(edit, 'the pull request body was corrected');
  assert.match(edit[edit.indexOf('--body') + 1], /Auto-merge: off — project policy.*parked/);
});

test('REQ-POLICY-5 linked worktrees use the same remote identity and policy is never read from a candidate worktree', () => {
  const main = repoWithOrigin();
  const linked = tmp('keel-policy-linked-');
  g(main, 'worktree', 'add', '-q', '-b', 'linked-policy', linked);
  setPolicy([{ url: 'https://github.com/example/widget.git', mode: 'archived' }]);
  assert.throws(
    () => run({ repo: linked, card: card('POL-linked'), config: fixtureConfig({ tiers: [builder] }) }),
    /project policy.*archived/,
  );
  assert.deepEqual(workerCalls(), []);

  const inside = join(main, 'projects.json');
  writeFileSync(inside, '{');
  process.env.KEEL_PROJECT_POLICY_FILE = inside;
  assert.throws(
    () => run({ repo: main, card: card('POL-untrusted'), config: fixtureConfig({ tiers: [builder] }) }),
    /project policy file.*outside every worktree/,
  );

  const link = join(tmp('keel-policy-link-'), 'projects.json');
  symlinkSync(inside, link);
  process.env.KEEL_PROJECT_POLICY_FILE = link;
  assert.throws(
    () => run({ repo: main, card: card('POL-symlink'), config: fixtureConfig({ tiers: [builder] }) }),
    /project policy file.*outside every worktree/,
  );
});
