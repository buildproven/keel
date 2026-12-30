import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { parseCard } from '../src/config.js';
import { gate, stageLine } from '../src/gate.js';
import { commit, fixtureConfig, fixtureRepo, tmp } from './helpers.js';

const scanCard = parseCard('# T-1: test card\nkind: chore\nsize: S\n');
const stage = (r, name) => r.results.find((x) => x.name === name);
// The fixture value is built at run time, so this file holds no secret-shaped literal (REQ-RUN-71).
const LEAK = { 'src/leak.js': `export const ${['to', 'ken'].join('')} = "${'abcdefghijkl'}";\n` };
const savedPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = savedPath;
});

/** A `gitleaks` on PATH that logs its arguments and flags `ken = "` in the scanned range, with or without a config. */
function fakeGitleaks(log) {
  const bin = tmp('keel-bin-');
  const file = join(bin, 'gitleaks');
  writeFileSync(
    file,
    `#!/bin/sh
echo "$*" >> "${log}"
prev=""
for a in "$@"; do
  case "$a" in
    --log-opts=*) range="\${a#--log-opts=}" ;;
  esac
  [ "$prev" = "--source" ] && source="$a"
  [ "$prev" = "--report-path" ] && report="$a"
  prev="$a"
done
if git -C "$source" log -p "$range" | grep -q 'ken = "'; then
  printf '[{"RuleID":"generic-api-key","File":"src/leak.js","StartLine":1,"Commit":"0123456789abcdef"}]' > "$report"
  exit 1
fi
printf '[]' > "$report"
`,
  );
  chmodSync(file, 0o755);
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
}

test('REQ-GATE-118 a repo that never names gitleaks gets the secrets stage with the default rules', () => {
  const log = join(tmp('keel-log-'), 'args');
  fakeGitleaks(log);
  const leaky = fixtureRepo();
  commit(leaky.dir, LEAK);
  const r = gate({ repo: leaky.dir, base: leaky.base, card: scanCard, config: fixtureConfig() });
  const secrets = stage(r, 'secrets');
  assert.equal(secrets?.pass, false, JSON.stringify(r.results));
  assert.equal(secrets.problems[0].rule, 'secret-detected');
  assert.equal(secrets.problems[0].path, 'src/leak.js');
  assert.equal(r.pass, false);
  const args = readFileSync(log, 'utf8');
  assert.match(args, new RegExp(`--log-opts=${leaky.base}\\.\\.[0-9a-f]{40}`), 'the scan covers the candidate range');
  assert.doesNotMatch(args, /--config/, 'no .gitleaks.toml anywhere: gitleaks uses its default rules');

  const clean = fixtureRepo();
  commit(clean.dir, { 'src/b.js': 'export const b = 1;\n' });
  const ok = gate({ repo: clean.dir, base: clean.base, card: scanCard, config: fixtureConfig() });
  assert.equal(stage(ok, 'secrets')?.pass, true, JSON.stringify(ok.results));
  assert.equal(ok.pass, true, JSON.stringify(ok.results));
});

test('REQ-GATE-117 without gitleaks installed, a repo that never names it passes the secrets stage with a visible note', () => {
  // A PATH with git and sh only: gitleaks is on none of it, wherever this machine keeps it.
  const bin = tmp('keel-bin-');
  for (const tool of ['git', 'sh']) symlinkSync(spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim(), join(bin, tool));
  process.env.PATH = bin;
  const { dir, base } = fixtureRepo();
  commit(dir, LEAK);
  const r = gate({ repo: dir, base, card: scanCard, config: fixtureConfig({ checks: {}, testCommand: 'true' }) });
  const secrets = stage(r, 'secrets');
  assert.equal(secrets?.pass, true, JSON.stringify(r.results));
  assert.deepEqual(secrets.problems, []);
  assert.equal(secrets.note.rule, 'gitleaks-unavailable');
  assert.match(secrets.note.detail, /brew install gitleaks/);
  // The note is in the line `keel gate` prints for the stage.
  assert.match(stageLine(secrets), /^PASS secrets \(note: gitleaks-unavailable: .*brew install gitleaks/);
});
