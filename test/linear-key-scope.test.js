import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { linearCapacity, linearDoctor } from '../src/doctor.js';
import { LinearKeyError, linearHttpClient } from '../src/linear-http.js';
import { BUGGY, FIXED_SRC, commit, fixtureRepo, tmp } from './helpers.js';

const BIN = resolve('bin/keel.js');

/** keel in `cwd` with no Linear key in its environment. */
const keelWithoutKey = (cwd, args) =>
  spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      KEEL_STATE_DIR: tmp('keel-state-'),
      TMPDIR: tmp('keel-tmpdir-'),
      LINEAR_API_KEY: [].join(''),
      LINEAR_BUILDPROVEN_KEY: '',
    },
  });

function repoWithProject() {
  const policy = JSON.stringify({ checks: { test: 'true' }, testCommand: 'true', linearProject: 'demo', review: false });
  const { dir, base } = fixtureRepo({ ...BUGGY, 'keel.json': policy });
  commit(dir, FIXED_SRC, 'fix: add');
  return { dir, base };
}

function assertOneLineStop(r, label) {
  assert.equal(r.status, 2, `${label}: ${r.stderr}`);
  const lines = r.stderr.split('\n').filter((l) => l.trim());
  assert.doesNotMatch(r.stderr, /\n\s+at /, `${label}: a stack trace is shown: ${r.stderr}`);
  assert.equal(lines.length, 1, `${label}: one line expected, got: ${r.stderr}`);
  assert.match(lines[0], /LINEAR_API_KEY/, label);
  assert.match(lines[0], /LINEAR_BUILDPROVEN_KEY/, label);
}

test('REQ-CLI-19 check-card <ISSUE-ID> with no Linear key stops with one line and exit 2, no stack trace', () => {
  const { dir } = repoWithProject();
  assertOneLineStop(keelWithoutKey(dir, ['check-card', 'DEMO-7', '--project', 'demo']), 'check-card');
});

test('REQ-CLI-19 gate --card <ISSUE-ID> with no Linear key stops with one line and exit 2, no stack trace', () => {
  const { dir } = repoWithProject();
  assertOneLineStop(keelWithoutKey(dir, ['gate', '--base', 'HEAD~1', '--card', 'DEMO-7', '--project', 'demo']), 'gate --card');
});

test('REQ-CLI-19 the missing-key error is a LinearKeyError that names both variables', async (t) => {
  const saved = { a: process.env.LINEAR_API_KEY, b: process.env.LINEAR_BUILDPROVEN_KEY };
  t.after(() => {
    for (const [name, v] of [
      ['LINEAR_API_KEY', saved.a],
      ['LINEAR_BUILDPROVEN_KEY', saved.b],
    ]) {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    }
  });
  delete process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_BUILDPROVEN_KEY;
  await assert.rejects(linearHttpClient().capacity(), (e) => e instanceof LinearKeyError && /LINEAR_API_KEY/.test(e.message));
});

async function capacityWith(t, { issues, teams }) {
  const original = globalThis.fetch;
  const saved = process.env.LINEAR_API_KEY;
  t.after(() => {
    globalThis.fetch = original;
    if (saved === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = saved;
  });
  process.env.LINEAR_API_KEY = ['lin', 'api', 'test'].join('_');
  const bodies = [];
  globalThis.fetch = async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return {
      ok: true,
      json: async () => ({
        data: {
          issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: Array.from({ length: issues }, (_, i) => ({ id: `i${i}` })) },
          teams: { nodes: teams.map((key) => ({ key, autoArchivePeriod: 1 })) },
        },
      }),
    };
  };
  const client = linearHttpClient();
  return { client, usage: await client.capacity(), bodies };
}

test('REQ-CLI-20 capacity() marks its issue count as API-key-accessible without assuming hidden teams appear in a query', async (t) => {
  const { client, usage, bodies } = await capacityWith(t, { issues: 10, teams: ['BUI'] });
  assert.equal(client.capacityScope, 'api-key-accessible');
  assert.doesNotMatch(bodies[0].query, /organization\s*{\s*teams/);
  assert.equal(usage.open, 10);
});

test('REQ-CLI-20 doctor warns that an API-key-accessible count is a lower bound', () => {
  const rows = linearCapacity({ open: 120, teams: [{ key: 'BUI', autoArchivePeriod: 1 }], capacityScope: 'api-key-accessible' });
  const warn = rows.find((r) => /lower bound/.test(r.text));
  assert.ok(warn, JSON.stringify(rows));
  assert.equal(warn.level, 'WARN');
  assert.match(warn.text, /API key can access/);
  assert.match(warn.text, /120/);
});

test('REQ-CLI-20 an API-key-accessible count at or over the limit is still a FAIL', () => {
  const teams = [{ key: 'BUI', autoArchivePeriod: 1 }];
  const rows = linearCapacity({ open: 250, teams, capacityScope: 'api-key-accessible' });
  assert.equal(rows[0].level, 'FAIL');
  assert.ok(rows.some((r) => /lower bound/.test(r.text)));
});

test('REQ-CLI-20 the doctor logs the lower-bound warning for the real client scope, without failing it', async () => {
  const env = { LINEAR_API_KEY: ['lin', 'test'].join('_') };
  const logs = [];
  const client = () => ({
    capacityScope: 'api-key-accessible',
    capacity: async () => ({ open: 30, teams: [{ key: 'BUI', autoArchivePeriod: 1 }] }),
  });
  assert.equal(await linearDoctor({ env, client, log: (l) => logs.push(l) }), false);
  assert.ok(
    logs.some((l) => /^WARN .*lower bound/.test(l)),
    logs.join('\n'),
  );
});
