import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { ledgerNotice } from '../src/ledger.js';
import { FIXTURE_TEST, commit, fixtureRepo, tmp } from './helpers.js';

const BIN = resolve('bin/keel.js');
const DAY = 86400000;
const NOW = new Date('2026-11-28T12:00:00Z');

const row = (at) => ({ run: 'r1', card: 'A-1', attempt: 1, tier: 0, attemptPass: true, usage: null, durationMs: 0, at });

/** A state dir whose ledger holds rows written at the given times (none: no ledger file at all). */
function stateWith(ats) {
  const dir = tmp('keel-state-');
  if (ats) writeFileSync(join(dir, 'ledger.jsonl'), ats.map((at) => `${JSON.stringify(row(at))}\n`).join(''));
  return dir;
}

/** Linear keys stripped, so `keel doctor` never reaches the real Linear API. */
const env = (state, over = {}) => {
  const e = { ...process.env, KEEL_STATE_DIR: state, ...over };
  for (const k of Object.keys(e)) if (k.startsWith('LINEAR_')) delete e[k];
  if (!('KEEL_POLLERS_HOST' in over)) delete e.KEEL_POLLERS_HOST;
  return e;
};

const keel = (args, state, over, cwd = tmp('keel-cwd-')) =>
  spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: env(state, over) });

const ago = (ms) => new Date(Date.now() - ms).toISOString();

test('REQ-REPORT-1 a ledger older than 48 h prints the stale line first, naming KEEL_POLLERS_HOST', () => {
  const rows = [row('2026-10-20T08:00:00Z'), row('2026-10-31T23:00:00Z'), row('2026-10-25T08:00:00Z')];
  assert.equal(
    ledgerNotice({ rows, file: '/s/ledger.jsonl', now: NOW, host: 'mbp' }),
    "this Mac's ledger ends 2026-10-31 (27 days ago); the pollers run elsewhere: run keel report there (ssh mbp)",
  );
  // Without KEEL_POLLERS_HOST the line says which Mac in words.
  assert.equal(
    ledgerNotice({ rows, file: '/s/ledger.jsonl', now: NOW, host: undefined }),
    "this Mac's ledger ends 2026-10-31 (27 days ago); the pollers run elsewhere: run keel report there (on the Mac that runs the nightly pollers)",
  );
  assert.equal(
    ledgerNotice({ rows, file: '/s/ledger.jsonl', now: NOW, host: '' }).endsWith('(on the Mac that runs the nightly pollers)'),
    true,
  );
  // Just past 48 h is stale; a row with no parseable date is ignored when another row has one.
  const edge = [row('2026-11-26T11:59:00Z'), row('not a date'), { run: 'x' }];
  assert.match(ledgerNotice({ rows: edge, file: '/s/ledger.jsonl', now: NOW, host: 'mbp' }), /ends 2026-11-26 \(2 days ago\)/);
});

test('REQ-REPORT-1 a long ledger is dated without overflowing the stack', () => {
  const rows = Array.from({ length: 300000 }, (_, i) => row(new Date(Date.parse('2026-10-01T00:00:00Z') + i * 1000).toISOString()));
  assert.match(ledgerNotice({ rows, file: '/s/ledger.jsonl', now: NOW, host: 'mbp' }), /ends 2026-10-04 \(/);
});

test('REQ-REPORT-1 keel report (every view) and keel doctor print the stale line before anything else', () => {
  const state = stateWith([ago(10 * DAY), ago(5 * DAY)]);
  const day = new Date(Date.now() - 5 * DAY).toISOString().slice(0, 10);
  const line = `keel: this Mac's ledger ends ${day} (5 days ago); the pollers run elsewhere: run keel report there (ssh mini.local)\n`;
  for (const view of [[], ['--escaped'], ['--dora'], ['--value'], ['--recur']]) {
    const r = keel(['report', ...view], state, { KEEL_POLLERS_HOST: 'mini.local' });
    assert.equal(r.status, 0, `${view}: ${r.stderr}`);
    assert.ok(r.stdout.startsWith(line), `${view}: ${r.stdout}`);
  }
  const { dir } = fixtureRepo();
  commit(dir, { 'keel.json': JSON.stringify({ checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST }) }, 'chore: keel');
  const d = keel(['doctor', '--repo', dir, '--base', 'HEAD'], state, { KEEL_POLLERS_HOST: 'mini.local' });
  assert.ok(d.stderr.startsWith(line), d.stderr);
});

test('REQ-REPORT-2 a fresh ledger prints no stale line', () => {
  assert.equal(ledgerNotice({ rows: [row('2026-11-26T12:01:00Z')], file: '/s/ledger.jsonl', now: NOW, host: 'mbp' }), null);
  // A row dated after the clock (skew between Macs) is fresh, not stale.
  assert.equal(ledgerNotice({ rows: [row('2026-11-29T12:00:00Z')], file: '/s/ledger.jsonl', now: NOW, host: 'mbp' }), null);
  const state = stateWith([ago(DAY)]);
  const r = keel(['report'], state, { KEEL_POLLERS_HOST: 'mini.local' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /ledger ends|ledger is empty/);
  assert.ok(r.stdout.startsWith('A-1 '), r.stdout);
});

test('REQ-REPORT-3 an empty ledger says so', () => {
  assert.equal(
    ledgerNotice({ rows: [], file: '/s/ledger.jsonl', now: NOW, host: 'mbp' }),
    "this Mac's ledger is empty (/s/ledger.jsonl does not exist)",
  );
  const empty = tmp('keel-state-');
  const file = join(empty, 'ledger.jsonl');
  writeFileSync(file, '');
  assert.equal(ledgerNotice({ rows: [], file, now: NOW, host: 'mbp' }), `this Mac's ledger is empty (${file} has no rows)`);
  // Rows but not one with a date: nothing says how old the data is.
  assert.equal(
    ledgerNotice({ rows: [{ run: 'x' }], file: '/s/ledger.jsonl', now: NOW, host: 'mbp' }),
    "this Mac's ledger has no dated rows (/s/ledger.jsonl)",
  );
  for (const state of [stateWith(null), stateWith([])]) {
    const before = keel(['report'], state);
    assert.equal(before.status, 0, before.stderr);
    const lines = before.stdout.split('\n').filter((l) => l.includes('ledger'));
    assert.equal(lines.length, 1, before.stdout);
    assert.match(before.stdout, /^keel: this Mac's ledger is empty \(.*ledger\.jsonl (does not exist|has no rows)\)\npassed 0\/0/);
  }
  const missing = tmp('keel-state-');
  mkdirSync(join(missing, 'receipts'));
  const { dir } = fixtureRepo();
  commit(dir, { 'keel.json': JSON.stringify({ checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST }) }, 'chore: keel');
  const d = keel(['doctor', '--repo', dir, '--base', 'HEAD'], missing);
  assert.match(d.stderr, /^keel: this Mac's ledger is empty \(/);
  assert.equal(d.status, 0, d.stderr); // the notice never fails the doctor
});
