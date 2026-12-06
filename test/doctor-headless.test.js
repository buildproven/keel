import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { workerCommand } from '../src/workers.js';
import { FIXTURE_TEST, commit, fixtureRepo, tmp } from './helpers.js';

const BIN = resolve('bin/keel.js');
const SIGN_IN = 'CLAUDE_CODE_OAUTH_TOKEN';
const signInValue = ['oauth', 'probe', 'value'].join('-');

/**
 * A stub `claude` first on PATH. `reply(prompt, claudeMd)` is the body of a JS function that returns the text the stub
 * answers; `fail` makes it print that line to stderr and exit 1 instead. Every call is logged as one JSON line.
 */
function stubBin({ reply = 'return prompt;', fail = null } = {}) {
  const bin = tmp('keel-bin-');
  const log = join(bin, 'calls');
  writeFileSync(
    join(bin, 'claude'),
    `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('9.8.7 (Claude Code)'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
const claudeMd = fs.existsSync('CLAUDE.md') ? fs.readFileSync('CLAUDE.md', 'utf8') : '';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, cwd: process.cwd(), prompt, claudeMd, signIn: process.env.${SIGN_IN} ?? null, git: fs.existsSync('.git') }) + '\\n');
${fail ? `process.stderr.write(${JSON.stringify(fail)} + '\\n'); process.exit(1);` : ''}
const text = ((prompt, claudeMd) => { ${reply} })(prompt, claudeMd);
console.log(JSON.stringify({ type: 'result', is_error: false, result: text, session_id: 's1' }));
`,
  );
  chmodSync(join(bin, 'claude'), 0o755);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho false\n');
  chmodSync(join(bin, 'gh'), 0o755);
  return { bin, log };
}

function repo() {
  const { dir } = fixtureRepo();
  commit(dir, { 'keel.json': JSON.stringify({ checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST }) }, 'chore: keel');
  return dir;
}

function doctor(dir, bin, args = ['--headless']) {
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, KEEL_STATE_DIR: tmp('keel-state-'), [SIGN_IN]: signInValue };
  delete env.LINEAR_API_KEY;
  delete env.LINEAR_BUILDPROVEN_KEY;
  return spawnSync(process.execPath, [BIN, 'doctor', ...args], { cwd: dir, encoding: 'utf8', env });
}

const calls = (log) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []);

test('REQ-CLI-21 keel doctor --headless starts one claude -p as a worker in a temp repo and fails when the reply lacks the CLAUDE.md marker', () => {
  const dir = repo();
  const { bin, log } = stubBin({ reply: 'return "ok";' }); // ignores CLAUDE.md, as bare mode does
  const r = doctor(dir, bin);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /FAIL headless claude skipped CLAUDE\.md \(bare mode\?\)/);
  const probes = calls(log);
  assert.equal(probes.length, 1);
  const [p] = probes;
  const config = loadConfig(dir, 'HEAD');
  const tier = config.tiers.find((t) => t.provider === 'claude');
  assert.deepEqual(p.argv, workerCommand(tier, '', config).args, 'the same flags a worker gets');
  assert.equal(p.signIn, signInValue, 'the worker sign-in env reaches the probe');
  assert.notEqual(p.cwd, dir);
  assert.ok(p.git, 'the probe runs in a git repo');
  const marker = p.claudeMd.match(/KEEL-[A-Z0-9]+/)?.[0];
  assert.ok(marker, p.claudeMd);
  assert.ok(!p.prompt.includes(marker), 'only CLAUDE.md holds the marker');
});

test('REQ-CLI-21 a reply that echoes only the prompt fails too, and plain keel doctor never starts claude', () => {
  const dir = repo();
  const echo = stubBin({ reply: 'return prompt;' });
  const bare = doctor(dir, echo.bin);
  assert.equal(bare.status, 1, bare.stderr);
  assert.match(bare.stderr, /skipped CLAUDE\.md \(bare mode\?\)/);
  const plain = stubBin({ reply: 'return claudeMd;' });
  const r = doctor(dir, plain.bin, []);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /headless/);
  assert.deepEqual(calls(plain.log), []);
});

test('REQ-CLI-22 when the headless probe fails on sign-in, keel doctor fails with auth and names CLAUDE_CODE_OAUTH_TOKEN', () => {
  const dir = repo();
  const { bin, log } = stubBin({ fail: 'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}' });
  const r = doctor(dir, bin);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /FAIL headless auth: .*CLAUDE_CODE_OAUTH_TOKEN/);
  assert.doesNotMatch(r.stderr, /bare mode/);
  assert.equal(calls(log).length, 1);
});

test('REQ-CLI-23 when the headless probe passes, keel doctor prints the Claude Code version it checked', () => {
  const dir = repo();
  const { bin, log } = stubBin({ reply: 'return claudeMd;' }); // reads CLAUDE.md, so the marker is in the reply
  const r = doctor(dir, bin);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /PASS headless claude read CLAUDE\.md \(Claude Code 9\.8\.7\)/);
  assert.equal(calls(log).length, 1);
});

test('REQ-CLI-21 with no claude tier in keel.json, keel doctor --headless starts nothing and says so', () => {
  const { dir } = fixtureRepo();
  const tiers = [{ provider: 'codex', model: 'm', effort: 'high' }];
  commit(dir, { 'keel.json': JSON.stringify({ checks: { test: FIXTURE_TEST }, testCommand: FIXTURE_TEST, tiers }) }, 'chore: keel');
  const { bin, log } = stubBin({ reply: 'return claudeMd;' });
  const r = doctor(dir, bin);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /INFO headless no claude tier in keel\.json; nothing to probe/);
  assert.deepEqual(calls(log), []);
});

test('REQ-CLI-21 --headless on a command other than doctor is a usage error', () => {
  const { dir } = fixtureRepo();
  for (const args of [
    ['gate', '--headless'],
    ['run', 'card.md', '--headless'],
    ['report', '--headless'],
  ]) {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, KEEL_STATE_DIR: tmp('keel-state-') },
    });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /^keel: --headless is an option of doctor only$/m);
    assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
  }
});
