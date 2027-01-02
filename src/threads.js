// The open review threads of a pull request, which branch protection's conversation rule blocks a merge on. `keel ship`
// (REQ-SHIP-39, -40) and `keel poll --merge` (REQ-MERGE-12, -13) share this one reader.

// The first 100 review threads and the first comment of each [GitHub's GraphQL page limit is 100]; a PR with more threads
// is not read past them, and the caller then waits as before (REQ-SHIP-40, REQ-MERGE-13).
const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes {
    isResolved isOutdated path line originalLine comments(first: 1) { nodes { author { login } body } }
  } } } }
}`;

const first = (text) => text.trim().split('\n')[0];

/**
 * Each unresolved review thread of `pr` (a pull request URL) that is not outdated, as
 * `<path>:<line> <author>: <first line of the comment>`, or an `error` when GitHub's answer cannot be read. `gh` runs
 * the GitHub CLI with an argv array and returns `{ status, stdout, stderr }` without throwing on a non-zero exit.
 */
export function openThreads(pr, gh) {
  const m = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(pr);
  if (!m) return { error: `${pr} is not a pull request URL` };
  const [, host, owner, name, number] = m;
  // --raw-field sends a string, --field turns `number` into the Int the query needs.
  const fields = [`query=${THREADS_QUERY}`, `owner=${owner}`, `name=${name}`].flatMap((f) => ['--raw-field', f]);
  const r = gh(['api', 'graphql', '--hostname', host, ...fields, '--field', `number=${number}`]);
  if (r.status !== 0)
    return { error: `gh api graphql failed (exit ${r.status}): ${first(`${r.stderr ?? ''}${r.stdout ?? ''}${r.error?.message ?? ''}`)}` };
  let nodes;
  try {
    nodes = JSON.parse(r.stdout).data.repository.pullRequest.reviewThreads.nodes;
  } catch {
    // REQ-SHIP-40, REQ-MERGE-13: only an answer that is not JSON, or JSON without the threads, lands here.
    return { error: `gh api graphql did not answer the review threads: ${first(r.stdout)}` };
  }
  if (!Array.isArray(nodes)) return { error: 'gh api graphql did not answer a list of review threads' };
  return {
    threads: nodes
      // GraphQL types `nodes` as `[PullRequestReviewThread]`: an element is null for a thread the token cannot see.
      .filter((t) => t && !t.isResolved && !t.isOutdated)
      .map((t) => {
        const comment = t.comments?.nodes?.[0];
        const line = t.line ?? t.originalLine;
        return `${t.path}${line === null || line === undefined ? '' : `:${line}`} ${comment?.author?.login ?? 'ghost'}: ${first(comment?.body ?? '')}`;
      }),
  };
}
