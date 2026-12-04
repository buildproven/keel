import assert from 'node:assert/strict';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertProjectPolicy, normalizeRemoteUrl } from '../src/project-policy.js';
import { commit, fixtureRepo, g, tmp } from './helpers.js';

test('REQ-POLICY-5 a policy repo reads its own registry from the trusted remote default branch', () => {
  const { dir } = fixtureRepo();
  const url = 'https://github.com/example/policy-owner.git';
  const registry = join(dir, 'repos.json');
  g(dir, 'remote', 'add', 'origin', url);
  commit(dir, { 'repos.json': JSON.stringify([{ url, mode: 'maintain' }]) });
  g(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  g(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const env = { KEEL_PROJECT_POLICY_FILE: registry };
  assert.equal(assertProjectPolicy(dir, 'run', env).mode, 'maintain');

  // Changes in the primary checkout cannot override the committed policy.
  writeFileSync(registry, JSON.stringify([{ url, mode: 'archived' }]));
  assert.equal(assertProjectPolicy(dir, 'run', env).mode, 'maintain');

  // A linked candidate gets the same trusted policy, but its own file cannot be used as policy.
  g(dir, 'checkout', '--', 'repos.json');
  const linked = tmp('policy-self-linked-');
  g(dir, 'worktree', 'add', '-q', '-b', 'policy-candidate', linked);
  assert.equal(assertProjectPolicy(linked, 'run', env).mode, 'maintain');
  assert.throws(
    () => assertProjectPolicy(linked, 'run', { KEEL_PROJECT_POLICY_FILE: join(linked, 'repos.json') }),
    /outside every worktree/,
  );

  // A newly fetched restrictive policy is re-read before the next action.
  commit(dir, { 'repos.json': JSON.stringify([{ url, mode: 'parked' }]) });
  g(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.throws(() => assertProjectPolicy(linked, 'merge', env), /parked/);
});

test('REQ-POLICY-5 a primary-checkout policy fails closed without a trusted remote default ref', () => {
  const { dir } = fixtureRepo();
  const url = 'https://github.com/example/policy-owner.git';
  g(dir, 'remote', 'add', 'origin', url);
  commit(dir, { 'repos.json': JSON.stringify([{ url, mode: 'maintain' }]) });
  assert.throws(
    () => assertProjectPolicy(dir, 'run', { KEEL_PROJECT_POLICY_FILE: join(dir, 'repos.json') }),
    /outside every worktree|trusted remote default/,
  );
});

test('REQ-POLICY-5 another repository uses the registry owner committed policy', () => {
  const { dir: owner } = fixtureRepo();
  const { dir: project } = fixtureRepo();
  const url = 'https://github.com/example/product.git';
  g(project, 'remote', 'add', 'origin', url);
  const registry = join(owner, 'repos.json');
  commit(owner, { 'repos.json': JSON.stringify([{ url, mode: 'parked' }]) });
  g(owner, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  g(owner, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  writeFileSync(registry, JSON.stringify([{ url, mode: 'maintain' }]));
  assert.throws(() => assertProjectPolicy(project, 'run', { KEEL_PROJECT_POLICY_FILE: registry }), /parked/);
});

test('REQ-POLICY-5 another repository can use a registry owner linked checkout without trusting its contents', () => {
  const { dir: owner } = fixtureRepo();
  const { dir: project } = fixtureRepo();
  const url = 'https://github.com/example/product.git';
  g(project, 'remote', 'add', 'origin', url);
  commit(owner, { 'repos.json': JSON.stringify([{ url, mode: 'parked' }]) });
  g(owner, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  g(owner, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const linked = tmp('registry-owner-linked-');
  g(owner, 'worktree', 'add', '-q', '-b', 'registry-owner-linked', linked);
  const registry = join(linked, 'repos.json');
  writeFileSync(registry, JSON.stringify([{ url, mode: 'maintain' }]));
  assert.throws(() => assertProjectPolicy(project, 'run', { KEEL_PROJECT_POLICY_FILE: registry }), /parked/);
});

test('REQ-POLICY-5 nested linked checkouts resolve the most specific worktree', () => {
  const { dir: owner } = fixtureRepo();
  const { dir: project } = fixtureRepo();
  const url = 'https://github.com/example/product.git';
  g(project, 'remote', 'add', 'origin', url);
  commit(owner, { 'repos.json': JSON.stringify([{ url, mode: 'parked' }]) });
  g(owner, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  g(owner, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const linked = join(owner, 'nested-worktree');
  g(owner, 'worktree', 'add', '-q', '-b', 'nested-registry', linked);
  const registry = join(linked, 'repos.json');
  writeFileSync(registry, JSON.stringify([{ url, mode: 'maintain' }]));
  assert.throws(() => assertProjectPolicy(project, 'run', { KEEL_PROJECT_POLICY_FILE: registry }), /parked/);
  assert.throws(() => assertProjectPolicy(linked, 'run', { KEEL_PROJECT_POLICY_FILE: registry }), /outside every worktree/);
});

test('REQ-POLICY-5 relative local remotes identify the same repository from a linked worktree', () => {
  const { dir } = fixtureRepo();
  g(dir, 'remote', 'add', 'origin', '../project-origin.git');
  const policy = join(tmp('policy-relative-'), 'repos.json');
  writeFileSync(policy, JSON.stringify([{ url: join(realpathSync(dir), '../project-origin.git'), mode: 'maintain' }]));
  const env = { KEEL_PROJECT_POLICY_FILE: policy };
  const linked = tmp('policy-relative-linked-');
  g(dir, 'worktree', 'add', '-q', '-b', 'relative-candidate', linked);
  assert.equal(assertProjectPolicy(dir, 'run', env).identity, assertProjectPolicy(linked, 'run', env).identity);
});

test('REQ-POLICY-5 local repositories with and without a git suffix stay distinct', () => {
  const root = tmp('policy-local-distinct-');
  const one = join(root, 'origin');
  const two = join(root, 'origin.git');
  g(root, 'init', '--bare', '-q', one);
  g(root, 'init', '--bare', '-q', two);
  assert.notEqual(normalizeRemoteUrl(one), normalizeRemoteUrl(two));
});
