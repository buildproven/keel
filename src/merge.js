import { exec } from './git.js';
import { readJsonl } from './ledger.js';
import { SELF_MERGE_ROWS, pollLedgerFile, recordPollAttempt } from './linear.js';
import { networkFailure } from './network.js';
import { GATE_CONTEXT } from './status.js';
import { openThreads } from './threads.js';

const OK_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const MERGEABLE_STATES = new Set(['CLEAN', 'HAS_HOOKS']);
const out = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}${r.error?.message ?? ''}`.trim().slice(-500);

/** Record the certified SHA for a poll backstop; `issue` is null for a hand-written card (REQ-MERGE-1, -9). */
export function recordSelfMerge(repo, { issue, pr, sha }) {
  recordPollAttempt(repo, { issue, outcome: 'self-merge', detail: { pr, sha, since: new Date().toISOString() } });
}

/** Self-merges of this repo not yet settled, oldest first (REQ-MERGE-2): a later row for the same PR settles one. */
export function pendingSelfMerges(repo) {
  const open = new Map();
  for (const r of readJsonl(pollLedgerFile())) {
    if (r.repo !== repo || !SELF_MERGE_ROWS.includes(r.outcome)) continue;
    if (r.outcome === 'self-merge') open.set(r.detail.pr, { issue: r.issue, ...r.detail });
    else open.delete(r.detail.pr);
  }
  return [...open.values()];
}

/**
 * The checks on the certified SHA (REQ-MERGE-2): every check run, commit status, and workflow run must have completed
 * successfully, and `keel/gate` must be among them. Returns { failed, waiting } as lists of names, and `rerun`: the IDs
 * of the failed workflow runs when only Actions checks failed, else none (REQ-MERGE-11).
 */
function checkState(repo, rollup, sha) {
  const failed = [];
  const waiting = [];
  const rerun = [];
  let statusFailed = false;
  let gate = false;
  for (const c of rollup ?? []) {
    if (c.__typename === 'StatusContext') {
      if (c.context === GATE_CONTEXT && c.state === 'SUCCESS') gate = true;
      if (c.state === 'SUCCESS') continue;
      const pending = ['PENDING', 'EXPECTED'].includes(c.state);
      (pending ? waiting : failed).push(c.context);
      if (!pending) statusFailed = true;
    } else {
      if (c.status !== 'COMPLETED') waiting.push(c.name);
      else if (!OK_CONCLUSIONS.has(c.conclusion)) failed.push(c.name);
    }
  }
  if (!gate) waiting.push(GATE_CONTEXT);
  // A workflow run exists before its check runs do; a queued one is waiting, not absent (REQ-MERGE-2). Every page is
  // read, so a run past the first cannot be missed (REQ-MERGE-7).
  const runs = exec(
    'gh',
    [
      'api',
      '--paginate',
      `repos/{owner}/{repo}/actions/runs?head_sha=${sha}&per_page=100`,
      '--jq',
      '[.workflow_runs[] | {id, name, status, conclusion}]',
    ],
    repo,
  );
  if (runs.status !== 0) waiting.push(`workflow runs (gh api: ${out(runs).slice(0, 200)})`);
  else
    // `--paginate --jq` prints one JSON array per page, each on its own line.
    for (const w of runs.stdout
      .split('\n')
      .filter((l) => l.trim())
      .flatMap((l) => JSON.parse(l))) {
      if (w.status !== 'completed') waiting.push(`workflow ${w.name}`);
      else if (!OK_CONCLUSIONS.has(String(w.conclusion).toUpperCase())) {
        failed.push(`workflow ${w.name}`);
        if (w.id) rerun.push(String(w.id));
      }
    }
  return { failed, waiting, rerun: statusFailed ? [] : rerun };
}

/** True when Keel already reran the red checks of this PR head (REQ-MERGE-11). */
const reran = (repo, p) =>
  readJsonl(pollLedgerFile()).some(
    (r) => r.repo === repo && r.outcome === 'check-rerun' && r.detail?.pr === p.pr && r.detail?.sha === p.sha,
  );

/** The PR's state and auto-merge request after a merge race, or null when `gh pr view` fails. */
function prAfterMerge(repo, pr) {
  const view = exec('gh', ['pr', 'view', pr, '--json', 'state,autoMergeRequest'], repo);
  return view.status === 0 ? JSON.parse(view.stdout) : null;
}

/**
 * What to do with one pending self-merge now (REQ-MERGE-2..7, -12): `{ act: 'merge' }`, `{ act: 'wait', why }`,
 * `{ act: 'rerun', ids, why }`, `{ act: 'fail', reason, threads? }`, `{ act: 'settle', outcome }`, or `{ act: 'skip', why }`.
 */
function decide(repo, p, timeoutMinutes, now, log) {
  const view = exec(
    'gh',
    ['pr', 'view', p.pr, '--json', 'state,isDraft,headRefOid,mergeable,mergeStateStatus,statusCheckRollup,autoMergeRequest'],
    repo,
  );
  const late = now - Date.parse(p.since) > timeoutMinutes * 60_000;
  const wait = (why, canTimeout = true) =>
    late && canTimeout ? { act: 'fail', reason: `checks not green after ${timeoutMinutes} minutes: ${why}` } : { act: 'wait', why };
  if (view.status !== 0) return wait(`the PR (gh pr view: ${out(view).slice(0, 200)})`);
  const pr = JSON.parse(view.stdout);
  const autoMerge = Boolean(pr.autoMergeRequest);
  if (pr.state === 'MERGED') return { act: 'settle', outcome: 'self-merged' };
  if (pr.state !== 'OPEN') return { act: 'settle', outcome: 'self-merge-closed' };
  if (pr.headRefOid !== p.sha) return { act: 'fail', reason: `head ${pr.headRefOid} is not the certified ${p.sha}` };
  // A conflict is REQ-LINEAR-23's: the poll closes the PR and builds the issue again.
  if (pr.mergeable === 'CONFLICTING') return { act: 'skip', why: 'conflicts with its base; left to the conflict rebuild' };
  if (pr.isDraft) return { act: 'fail', reason: 'the PR is a draft' };
  const { failed, waiting, rerun } = checkState(repo, pr.statusCheckRollup, p.sha);
  const again = reran(repo, p);
  if (failed.length && rerun.length && !again) return { act: 'rerun', ids: rerun, why: `failed ${failed.join(', ')}` };
  // BLOCKED with nothing left to wait for: a required check is red twice, so GitHub never merges it (REQ-MERGE-11).
  if (failed.length && again && !waiting.length && pr.mergeStateStatus === 'BLOCKED')
    return { act: 'fail', reason: `check ${failed.join(', ')} failed again after one rerun` };
  if (failed.length)
    return autoMerge
      ? { act: 'wait', why: `GitHub auto-merge remains armed despite failed check ${failed.join(', ')}` }
      : { act: 'fail', reason: `check ${failed.join(', ')} failed` };
  // Keel never moves the certified head, so a branch that must be up to date cannot become mergeable by waiting,
  // even for a check still pending (REQ-MERGE-6). With auto-merge on, the poll updates the branch, gates the new head,
  // and records it on this self-merge (REQ-LINEAR-58, REQ-MERGE-10).
  if (pr.mergeStateStatus === 'BEHIND')
    return autoMerge
      ? { act: 'skip', why: 'is behind its base with auto-merge on; left to the branch update' }
      : { act: 'fail', reason: 'the branch is behind its base, and Keel never changes the certified head' };
  if (waiting.length) return wait(waiting.join(', '), !autoMerge);
  // Branch protection's conversation rule blocks a PR with an open thread, and no check names it: neither GitHub
  // auto-merge nor the poll can merge it until someone resolves it (REQ-MERGE-12).
  if (pr.mergeStateStatus === 'BLOCKED') {
    const { threads, error } = openThreads(p.pr, (args) => exec('gh', args, repo));
    if (error) log(`${p.issue ?? p.pr}: could not read the review threads of ${p.pr}: ${error}`); // REQ-MERGE-13
    if (threads?.length) return { act: 'fail', reason: `blocked by ${threads.length} unresolved review thread(s)`, threads };
  }
  if (!MERGEABLE_STATES.has(pr.mergeStateStatus)) return wait(`merge state ${pr.mergeStateStatus}`, !autoMerge);
  return { act: 'merge' };
}

/**
 * Move the issue of a merged self-merge PR to Done (REQ-MERGE-8), unless it is already closed: Linear's GitHub
 * integration closes it only for repos it is installed on. Returns null, or the error message of a failed move, which
 * is also commented on the issue so it shows where a human looks.
 */
async function closeMerged(client, p, log) {
  try {
    if (['completed', 'canceled'].includes(await client.stateType(p.issue))) return null;
    await client.done(p.issue);
  } catch (e) {
    // No network stops the poll (REQ-LINEAR-40): the comment would fail the same way. Only the read or move failed here.
    const down = networkFailure(e);
    if (down) {
      log(`${p.issue}: merged ${p.pr} but not moved to Done: network unreachable (${down.host}: ${down.code})`);
      throw e;
    }
    // A failed read or move is reported, never thrown: the merge is already settled, so no later poll retries it.
    return client.comment(p.issue, `keel: ${p.pr} merged, but keel could not move it to Done (${e.message}). Close it by hand.`).then(
      () => e.message,
      (c) => `${e.message}; the comment that says so failed too: ${c.message}`,
    );
  }
  await client.comment(p.issue, `keel: merged ${p.pr} at ${p.sha}; moved to Done.`);
  return null;
}

/**
 * Finish pending self-merges (REQ-MERGE-2..7), at the start of `keel poll --merge`: merge each whose checks are all
 * green with `gh pr merge --squash --match-head-commit <certified sha>`, report each that cannot merge on the PR and
 * the issue, and leave the rest pending for a later poll, so no repo's poll waits on CI. Returns poll results:
 * `merged` and `mergeFailed` (the poll then exits 1).
 */
export async function finishSelfMerges({ repo, config, client, log, now = Date.now() }) {
  const results = [];
  for (const p of pendingSelfMerges(repo)) {
    const label = p.issue ?? p.pr;
    let d = decide(repo, p, config.selfMergeTimeoutMinutes, now, log);
    if (d.act === 'merge') {
      const m = exec('gh', ['pr', 'merge', p.pr, '--squash', '--match-head-commit', p.sha], repo);
      if (m.status === 0) d = { act: 'settle', outcome: 'self-merged', merged: true };
      // GitHub auto-merge may merge the PR between the read and the call (REQ-MERGE-10): that is a merge, not a failure.
      else {
        const after = prAfterMerge(repo, p.pr);
        if (after?.state === 'MERGED') d = { act: 'settle', outcome: 'self-merged' };
        else if (after?.autoMergeRequest) d = { act: 'wait', why: `GitHub auto-merge remains armed after gh pr merge failed: ${out(m)}` };
        else d = { act: 'fail', reason: `gh pr merge failed: ${out(m)}` };
      }
    }
    if (d.act === 'rerun') {
      // Recorded first, so a red check is rerun once whatever gh answers (REQ-MERGE-11).
      recordPollAttempt(repo, { issue: p.issue, outcome: 'check-rerun', detail: { pr: p.pr, sha: p.sha, runs: d.ids } });
      for (const id of d.ids) {
        const r = exec('gh', ['run', 'rerun', id, '--failed'], repo);
        log(`${label}: ${r.status === 0 ? 'reran' : 'could not rerun'} the ${d.why} of ${p.pr} once${r.status === 0 ? '' : `: ${out(r)}`}`);
      }
    } else if (d.act === 'wait') log(`${label}: self-merge waits for ${d.why}`);
    else if (d.act === 'skip') log(`${label}: self-merge of ${p.pr} ${d.why}`);
    else if (d.act === 'settle') {
      recordPollAttempt(repo, { issue: p.issue, outcome: d.outcome, detail: { pr: p.pr, sha: p.sha } });
      if (d.merged) {
        log(`${label}: merged ${p.pr} at ${p.sha}`);
        results.push({ outcome: 'merged', issue: p.issue });
      } else log(`${label}: ${p.pr} was ${d.outcome === 'self-merged' ? 'merged' : 'closed'} outside Keel; self-merge dropped`);
      if (d.outcome === 'self-merged' && p.issue) {
        const failed = await closeMerged(client, p, log);
        if (failed) {
          log(`${label}: merged but could not move to Done (${failed})`);
          results.push({ outcome: 'closeFailed', issue: p.issue, detail: failed });
        }
      }
    } else {
      // Recorded first, so a comment error cannot make the next poll report it again (REQ-MERGE-3).
      recordPollAttempt(repo, { issue: p.issue, outcome: 'self-merge-failed', detail: { pr: p.pr, sha: p.sha, reason: d.reason } });
      // A code block: a review comment's first line posted as text could mention a person or summon a bot (REQ-MERGE-12).
      const threads = d.threads ? `\n\n\`\`\`\n${d.threads.join('\n')}\n\`\`\`` : '';
      const body = `keel: not merged: ${d.reason}. The PR stays open for a human.${threads}`;
      log(`${label}: ${body}`);
      const c = exec('gh', ['pr', 'comment', p.pr, '--body', body], repo);
      if (c.status !== 0) log(`${label}: PR comment failed: ${out(c)}`);
      if (p.issue) await client.comment(p.issue, body);
      results.push({ outcome: 'mergeFailed', issue: p.issue, detail: d.reason });
    }
  }
  return results;
}
