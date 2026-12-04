import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { exec } from './git.js';

const MODES = new Set(['finish', 'validate', 'maintain', 'parked', 'archived']);
const RESTRICTED = new Set(['parked', 'archived']);

export class ProjectPolicyError extends Error {}

const stripRepositorySuffix = (path) => path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');

/** One identity for HTTPS, SSH, and scp-form Git remotes; local paths stay absolute (REQ-POLICY-1, REQ-POLICY-5). */
export function normalizeRemoteUrl(value, base = process.cwd()) {
  if (typeof value !== 'string' || !value.trim()) throw new ProjectPolicyError('remote URL must be a non-empty string');
  const raw = value.trim();
  if (/^file:/i.test(raw)) {
    try {
      return `file:${resolve(fileURLToPath(new URL(raw)))}`;
    } catch (error) {
      throw new ProjectPolicyError(`remote URL ${JSON.stringify(raw)} is invalid: ${error.message}`);
    }
  }
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const path = stripRepositorySuffix(decodeURIComponent(url.pathname));
      if (!url.hostname || !path) throw new Error('host and repository path are required');
      return `${url.host.toLowerCase()}/${url.hostname.toLowerCase() === 'github.com' ? path.toLowerCase() : path}`;
    } catch (error) {
      throw new ProjectPolicyError(`remote URL ${JSON.stringify(raw)} is invalid: ${error.message}`);
    }
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(raw);
  if (scp) {
    const path = stripRepositorySuffix(scp[2]);
    if (!path) throw new ProjectPolicyError(`remote URL ${JSON.stringify(raw)} has no repository path`);
    return `${scp[1].toLowerCase()}/${scp[1].toLowerCase() === 'github.com' ? path.toLowerCase() : path}`;
  }
  // Unlike GitHub URLs, local paths ending in .git and the same path without it
  // can name two different repositories. Do not collapse their identities.
  return `file:${resolve(base, raw)}`;
}

const inside = (file, root) => {
  const rel = relative(root, file);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

function worktreeRoots(repo) {
  const listed = exec('git', ['worktree', 'list', '--porcelain', '-z'], repo);
  if (listed.error || listed.status !== 0)
    throw new ProjectPolicyError(`cannot resolve repository worktrees: ${(listed.stderr ?? listed.error?.message ?? '').trim()}`);
  const roots = listed.stdout
    .split('\0')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => {
      const root = line.slice('worktree '.length);
      try {
        return realpathSync(root);
      } catch {
        return resolve(root); // A stale worktree cannot supply the configured file, but it remains part of the trust boundary.
      }
    });
  if (!roots.length) throw new ProjectPolicyError('cannot resolve repository worktrees: no primary worktree');
  return roots;
}

function trustedPolicyPath(repo, configured) {
  const path = resolve(configured);
  let real;
  try {
    real = realpathSync(path);
  } catch (error) {
    throw new ProjectPolicyError(`cannot read project policy ${path}: ${error.message}`);
  }
  const roots = worktreeRoots(repo);
  const owner = roots.filter((root) => inside(real, root)).sort((a, b) => b.length - a.length)[0];
  if (owner && owner !== roots[0])
    throw new ProjectPolicyError(`project policy file ${real} must be outside every worktree of the candidate repository`);
  const root = exec('git', ['rev-parse', '--show-toplevel'], dirname(real));
  if (root.status !== 0) return { path: real, content: null };
  const policyRepo = root.stdout.trim();
  const policyRoots = worktreeRoots(policyRepo);
  const policyRoot = policyRoots.filter((worktree) => inside(real, worktree)).sort((a, b) => b.length - a.length)[0];
  if (policyRoot) {
    const ref = exec('git', ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], policyRepo);
    if (ref.status === 0 && ref.stdout.trim().startsWith('refs/remotes/origin/')) {
      const name = relative(policyRoot, real).split(sep).join('/');
      const committed = exec('git', ['show', `${ref.stdout.trim()}:${name}`], policyRepo);
      if (committed.status === 0) return { path: real, content: committed.stdout };
    }
  }
  throw new ProjectPolicyError(
    `project policy file ${real} must be outside every worktree of the candidate repository or have a trusted remote default branch`,
  );
}

function readPolicy(repo, configured) {
  const { path, content } = trustedPolicyPath(repo, configured);
  let records;
  try {
    records = JSON.parse(content ?? readFileSync(path, 'utf8'));
  } catch (error) {
    throw new ProjectPolicyError(`project policy ${path} must be a valid JSON array: ${error.message}`);
  }
  if (!Array.isArray(records)) throw new ProjectPolicyError(`project policy ${path} must be a JSON array`);
  const entries = new Map();
  for (const [index, record] of records.entries()) {
    if (!record || typeof record !== 'object' || Array.isArray(record))
      throw new ProjectPolicyError(`project policy ${path} record ${index + 1} must be an object with url and mode`);
    if (typeof record.url !== 'string' || !record.url.trim())
      throw new ProjectPolicyError(`project policy ${path} record ${index + 1} url must be a non-empty string`);
    if (typeof record.mode !== 'string' || !MODES.has(record.mode))
      throw new ProjectPolicyError(
        `project policy ${path} record ${index + 1} has unknown mode ${JSON.stringify(record.mode)}; use finish, validate, maintain, parked, or archived`,
      );
    let identity;
    try {
      identity = normalizeRemoteUrl(record.url, dirname(path));
    } catch (error) {
      throw new ProjectPolicyError(`project policy ${path} record ${index + 1}: ${error.message}`);
    }
    if (entries.has(identity)) throw new ProjectPolicyError(`project policy ${path} has duplicate entries for ${identity}`);
    entries.set(identity, record.mode);
  }
  return { path, entries };
}

/**
 * Re-read the owner-controlled policy for every decision point. With no configured file this is a no-op
 * (REQ-POLICY-3); otherwise any missing identity or restrictive mode fails closed (REQ-POLICY-1, REQ-POLICY-2).
 */
export function assertProjectPolicy(repo, action = 'start builders', env = process.env) {
  const configured = env.KEEL_PROJECT_POLICY_FILE;
  if (!configured) return null;
  const { path, entries } = readPolicy(repo, configured);
  const remote = exec('git', ['remote', 'get-url', 'origin'], repo);
  if (remote.error || remote.status !== 0 || !remote.stdout.trim())
    throw new ProjectPolicyError(
      `cannot resolve repository identity from origin while project policy ${path} is configured: ${(remote.stderr ?? remote.error?.message ?? '').trim() || 'origin is missing'}`,
    );
  let identity;
  try {
    identity = normalizeRemoteUrl(remote.stdout.trim(), worktreeRoots(repo)[0]);
  } catch (error) {
    throw new ProjectPolicyError(`cannot resolve repository identity from origin: ${error.message}`);
  }
  const mode = entries.get(identity);
  if (!mode) throw new ProjectPolicyError(`project policy ${path} has no entry for repository ${identity}; refusing to ${action}`);
  if (RESTRICTED.has(mode))
    throw new ProjectPolicyError(`project policy ${path} sets repository ${identity} to ${mode}; refusing to ${action}`);
  return { path, identity, mode };
}
