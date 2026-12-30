import { CardError } from './config.js';
import { LINEAR_KEY_NAMES, linearKey } from './env.js';

/**
 * No Linear key is set (REQ-CLI-19). A CardError, so `bin/keel.js` prints its one-line message and exits 2 with no stack
 * trace, as for a bad card: the key is input to the command, not a fault in Keel. It lives here, not in `src/env.js`,
 * which must load with only the `node:fs` functions it uses (the REQ-RUN-40 tests mock `node:fs`).
 */
export class LinearKeyError extends CardError {}

/** Where a follow-up goes (REQ-LINEAR-22): its source issue's team and project, else the named project and its team. */
async function home(apiKey, sourceId, project) {
  if (sourceId) {
    const issue = (await gql(apiKey, ISSUE_HOME, { id: sourceId })).issue;
    return { teamId: issue.team.id, projectId: issue.project?.id };
  }
  const nodes = (await gql(apiKey, PROJECT_HOME, { name: project })).projects.nodes;
  if (nodes.length !== 1 || !nodes[0].teams.nodes.length)
    throw new Error(`Linear project "${project}" not found as exactly one project with a team; cannot file the follow-up`);
  return { teamId: nodes[0].teams.nodes[0].id, projectId: nodes[0].id };
}

const ENDPOINT = 'https://api.linear.app/graphql';

// Connection errors raised before any response: the server closed a pooled keep-alive socket, often the first call
// after a run of many minutes. undici never retries a POST, so the client does (REQ-LINEAR-36). A query is safe to send
// again after any of them. A mutation is sent again only after EPIPE, where the request body never reached Linear: a
// reset or closed socket may come after Linear applied it, and a replay would post a second comment or issue.
const DEAD_CONNECTION = new Set(['EPIPE', 'ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);
const RETRIES = 2;
const retryable = (query, code) => code === 'EPIPE' || (DEAD_CONNECTION.has(code) && !/^\s*mutation\b/.test(query));

async function post(apiKey, query, variables) {
  const init = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: apiKey },
    body: JSON.stringify({ query, variables }),
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(ENDPOINT, init);
    } catch (e) {
      // Any other error, or the last try, is the caller's to see (REQ-LINEAR-6: the poll fails visibly).
      if (attempt >= RETRIES || !retryable(query, e?.cause?.code)) throw e;
    }
  }
}

async function gql(apiKey, query, variables) {
  const res = await post(apiKey, query, variables);
  const body = await res.json();
  if (!res.ok) throw new Error(`Linear API HTTP ${res.status}: ${body.errors?.[0]?.message ?? 'request failed'}`);
  if (body.errors?.length) throw new Error(`Linear API error: ${body.errors.map((e) => e.message).join('; ')}`);
  return body.data;
}

const LIST_ISSUES = `
  query ($filter: IssueFilter, $after: String, $includeArchived: Boolean) {
    issues(filter: $filter, first: 100, after: $after, includeArchived: $includeArchived) {
      pageInfo { hasNextPage endCursor }
      nodes {
        identifier title description priority createdAt estimate labels(first: 10) { nodes { name } }
        inverseRelations(first: 20) { nodes { type issue { identifier state { type } project { name } } } }
        parent { identifier description }
      }
    }
  }
`;

const COMMENT = `mutation ($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }`;

const ISSUE_COMMENTS = `
  query ($id: String!, $after: String) {
    issue(id: $id) { comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { body } } }
  }
`;

const TEAM_STATES = `
  query ($id: String!) {
    issue(id: $id) { team { states { nodes { id name type } } } }
  }
`;

const STATE_TYPE = `query ($id: String!) { issue(id: $id) { state { type } } }`;

const ISSUE_STATE = `query ($id: String!) { issue(id: $id) { state { type } project { name } } }`;

const ISSUE_HOME = `query ($id: String!) { issue(id: $id) { team { id } project { id } } }`;

const PROJECT_HOME = `query ($name: String!) { projects(filter: { name: { eq: $name } }, first: 2) { nodes { id teams(first: 1) { nodes { id } } } } }`;

const CREATE_ISSUE = `mutation ($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier } } }`;

/**
 * The completed `blocks` blockers of a listed issue as `{ completedBlockers: [{ id, project }] }` (project null when the
 * blocker is in no project), or `{}` when it has none (REQ-LINEAR-65). A canceled blocker is in neither list.
 */
function completedBlockers(node) {
  const done = (node.inverseRelations?.nodes ?? [])
    .filter((r) => r.type === 'blocks' && r.issue.state.type === 'completed')
    .map((r) => ({ id: r.issue.identifier, project: r.issue.project?.name ?? null }));
  return done.length ? { completedBlockers: done } : {};
}

const LABELS = `query ($name: String!) { issueLabels(filter: { name: { eqIgnoreCase: $name } }, first: 50) { nodes { id name team { id } } } }`;

/**
 * The ID of the label named `name` (any case) that an issue of team `teamId` can carry: the team's own label first, else
 * a workspace label (REQ-LINEAR-63). None is an error, so the issue is never filed without the label it needs.
 */
async function labelId(apiKey, name, teamId) {
  const nodes = (await gql(apiKey, LABELS, { name })).issueLabels.nodes;
  const label = nodes.find((l) => l.team?.id === teamId) ?? nodes.find((l) => !l.team);
  if (!label) throw new Error(`no Linear label "${name}" in the workspace or the issue's team; create it in Linear`);
  return label.id;
}

const BLOCKS = `mutation ($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }`;

const DELETE_ISSUE = `mutation ($id: String!) { issueDelete(id: $id) { success } }`;

const ISSUE_ID = `query ($id: String!) { issue(id: $id) { id } }`;

const SET_DESCRIPTION = `mutation ($id: String!, $description: String!) { issueUpdate(id: $id, input: { description: $description }) { success } }`;

const SET_PRIORITY = `mutation ($id: String!, $priority: Int!) { issueUpdate(id: $id, input: { priority: $priority }) { success } }`;

const CAPACITY = `
  query ($after: String) {
    issues(first: 250, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } }
    teams { nodes { key autoArchivePeriod } }
  }
`;

const CLOSED_ISSUES = `
  query ($filter: IssueFilter, $after: String) {
    issues(filter: $filter, first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id identifier } }
  }
`;

const ARCHIVE_ISSUE = `mutation ($id: String!) { issueArchive(id: $id) { success } }`;

const IDLE_ISSUES = `
  query ($filter: IssueFilter, $after: String) {
    issues(filter: $filter, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { identifier title updatedAt state { type } project { name } attachments(first: 20) { nodes { url } } }
    }
  }
`;

// A GitHub pull request link on an issue (REQ-LINEAR-57). Linear's API documents no PR state field, so a linked PR counts
// as open: a started issue with one is never canceled as stale.
const PR_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/;

const MOVE_ISSUE = `mutation ($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`;

/**
 * Real Linear client (REQ-LINEAR-7): Linear's GraphQL HTTP API with LINEAR_API_KEY or LINEAR_BUILDPROVEN_KEY. Keel is a plain
 * CLI subprocess with no MCP access, so this — not the session's MCP tools — is what `keel poll` uses.
 */
export function linearHttpClient() {
  const key = () => {
    const found = linearKey(process.env);
    if (!found) {
      throw new LinearKeyError(
        `${LINEAR_KEY_NAMES.map((n) => `${n} is not set`).join(' and ')}; keel poll needs a Linear personal API key in one of them`,
      );
    }
    return found.value;
  };

  return {
    // REQ-CLI-20: Linear applies the key's team access to this query. The response cannot reveal teams the key cannot
    // access, so consumers must treat the issue count as a lower bound unless they know the key reaches every team.
    capacityScope: 'api-key-accessible',
    async listIssues(project, { closedWithinDays, stateTypes } = {}) {
      const apiKey = key();
      const open = { state: { type: stateTypes ? { in: stateTypes } : { nin: ['completed', 'canceled'] } } };
      // Dedupe of found work also counts issues closed lately, so work fixed by hand is not filed again (REQ-LINEAR-22).
      // Keel archives closed issues at once (REQ-LINEAR-39), so that read includes archived ones.
      const since = `-P${closedWithinDays}D`;
      const filter = closedWithinDays
        ? { project: { name: { eq: project } }, or: [open, { completedAt: { gt: since } }, { canceledAt: { gt: since } }] }
        : { project: { name: { eq: project } }, ...open };
      const archived = closedWithinDays ? { includeArchived: true } : {};
      // Every page: an issue past the first 100 must still be picked, and a follow-up still deduped (REQ-LINEAR-22).
      const nodes = [];
      let after = null;
      do {
        const page = (await gql(apiKey, LIST_ISSUES, { filter, ...archived, ...(after ? { after } : {}) })).issues;
        nodes.push(...page.nodes);
        after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
      } while (after);
      return nodes.map((n) => ({
        id: n.identifier,
        title: n.title,
        description: n.description,
        priority: n.priority,
        createdAt: n.createdAt,
        estimate: n.estimate,
        labels: n.labels.nodes.map((l) => l.name),
        // Open issues that block this one (REQ-LINEAR-20); a closed blocker no longer holds it back.
        blockedBy: (n.inverseRelations?.nodes ?? [])
          .filter((r) => r.type === 'blocks' && !['completed', 'canceled'].includes(r.issue.state.type))
          .map((r) => r.issue.identifier),
        // Completed blockers with their project, so the poll holds the issue until base has the work (REQ-LINEAR-65);
        // an issue with none keeps the shape it had.
        ...completedBlockers(n),
        // The parent issue whose `[shared]` requirements this card must keep (REQ-CARD-26); a top-level issue has none.
        ...(n.parent ? { parent: { id: n.parent.identifier, description: n.parent.description } } : {}),
      }));
    },
    /**
     * Unarchived issues in the workspace (the query leaves archived ones out) and each team's auto-archive period
     * (REQ-CLI-16). The count covers only issues the key can access; `capacityScope` makes that limit visible to the
     * doctor because the response cannot identify inaccessible teams (REQ-CLI-20).
     */
    async capacity() {
      const apiKey = key();
      let open = 0;
      let teams = [];
      let after = null;
      do {
        const data = await gql(apiKey, CAPACITY, after ? { after } : {});
        open += data.issues.nodes.length;
        teams = data.teams.nodes;
        after = data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null;
      } while (after);
      return { open, teams };
    },
    /**
     * Archive the workspace's closed (completed, canceled or duplicate) issues, in every project and in none, so they
     * stop counting toward Linear's Free-plan limit (REQ-LINEAR-39, REQ-LINEAR-61); returns their identifiers.
     */
    async archiveClosed() {
      const apiKey = key();
      const filter = { state: { type: { in: ['completed', 'canceled', 'duplicate'] } } };
      const closed = [];
      let after = null;
      do {
        const page = (await gql(apiKey, CLOSED_ISSUES, { filter, ...(after ? { after } : {}) })).issues;
        closed.push(...page.nodes);
        after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
      } while (after);
      for (const issue of closed)
        if (!(await gql(apiKey, ARCHIVE_ISSUE, { id: issue.id })).issueArchive.success)
          throw new Error(`Linear did not archive ${issue.identifier}`);
      return closed.map((i) => i.identifier);
    },
    /**
     * The workspace's open issues, in every project and in none, with no activity (`updatedAt`) for `days` days, every
     * page (REQ-LINEAR-57): each with its state type, project name, and whether a GitHub PR is linked.
     */
    async staleIssues(days) {
      const apiKey = key();
      const filter = { state: { type: { nin: ['completed', 'canceled'] } }, updatedAt: { lt: `-P${days}D` } };
      const nodes = [];
      let after = null;
      do {
        const page = (await gql(apiKey, IDLE_ISSUES, { filter, ...(after ? { after } : {}) })).issues;
        nodes.push(...page.nodes);
        after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
      } while (after);
      return nodes.map((n) => ({
        id: n.identifier,
        title: n.title,
        stateType: n.state.type,
        project: n.project?.name ?? null,
        updatedAt: n.updatedAt,
        openPr: n.attachments.nodes.some((a) => PR_URL.test(a.url)),
      }));
    },
    /** Move a stale issue (REQ-LINEAR-57) to its team's first canceled-type state. */
    async cancel(issueId) {
      const apiKey = key();
      const data = await gql(apiKey, TEAM_STATES, { id: issueId });
      const target = data.issue.team.states.nodes.find((s) => s.type === 'canceled');
      if (!target) throw new Error(`no "canceled"-type state found on the team for issue ${issueId}; not canceling it`);
      if (!(await gql(apiKey, MOVE_ISSUE, { id: issueId, stateId: target.id })).issueUpdate.success)
        throw new Error(`Linear did not cancel ${issueId}`);
    },
    async comment(issueId, body) {
      const apiKey = key();
      await gql(apiKey, COMMENT, { issueId, body });
    },
    /** The bodies of every comment on the issue, every page (REQ-RUN-102: the flaky watch counts its repeats). */
    async issueComments(issueId) {
      const apiKey = key();
      const bodies = [];
      let after = null;
      do {
        const page = (await gql(apiKey, ISSUE_COMMENTS, { id: issueId, ...(after ? { after } : {}) })).issue.comments;
        bodies.push(...page.nodes.map((n) => n.body));
        after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
      } while (after);
      return bodies;
    },
    /** The issue's current state type, read fresh (REQ-LINEAR-16): it may have closed while Keel ran. */
    async stateType(issueId) {
      const data = await gql(key(), STATE_TYPE, { id: issueId });
      return data.issue.state.type;
    },
    /**
     * The issue's state type and project name (null in no project), read fresh (REQ-LINEAR-65): a completed prerequisite
     * holds a card only when it is of the card's project.
     */
    async issueState(issueId) {
      const { issue } = await gql(key(), ISSUE_STATE, { id: issueId });
      return { state: issue.state.type, project: issue.project?.name ?? null };
    },
    /**
     * File found work in the source issue's team and project (REQ-LINEAR-22); returns the new identifier. Each
     * `blockedBy` issue gets a `blocks` relation to it, so the loop waits for that issue (REQ-LINEAR-28, -20). Each name in
     * `labels` becomes a label of the issue (REQ-LINEAR-63).
     */
    async createIssue(sourceId, { title, description, priority, blockedBy = [], parent = null, labels = [] }, project) {
      const apiKey = key();
      const input = { ...(await home(apiKey, sourceId, project)), title, description, priority };
      if (labels.length) {
        input.labelIds = [];
        for (const name of labels) input.labelIds.push(await labelId(apiKey, name, input.teamId));
      }
      // A split card is a sub-issue of the issue it came from (REQ-LINEAR-33); Linear takes the parent's UUID.
      if (parent) input.parentId = (await gql(apiKey, ISSUE_ID, { id: parent })).issue.id;
      const data = await gql(apiKey, CREATE_ISSUE, { input });
      if (!data.issueCreate.success) throw new Error(`Linear did not create the follow-up "${title}"`);
      const id = data.issueCreate.issue.identifier;
      for (const blocker of blockedBy) {
        // Created without its relation, the follow-up would be deduped by title on retry and built before its source:
        // delete it, so the next poll files it again whole (REQ-LINEAR-28).
        const linked = await gql(apiKey, BLOCKS, { input: { issueId: blocker, relatedIssueId: id, type: 'blocks' } }).then(
          (d) => (d.issueRelationCreate.success ? null : 'Linear refused the relation'),
          (e) => e.message,
        );
        if (!linked) continue;
        const undone = await gql(apiKey, DELETE_ISSUE, { id }).then(
          (d) => (d.issueDelete.success ? null : 'Linear refused the delete'),
          (e) => e.message,
        );
        // An unlinked follow-up that stays would be deduped by title on retry: say so, so a human removes it.
        if (undone)
          throw new Error(
            `could not mark follow-up ${id} blocked by ${blocker} (${linked}); could not delete ${id} (${undone}); delete it by hand`,
          );
        throw new Error(`could not mark follow-up ${id} blocked by ${blocker} (${linked}); deleted ${id} so the next poll files it again`);
      }
      return id;
    },
    /** Replace an issue's description: a refined card above the original text (REQ-LINEAR-33). */
    async setDescription(issueId, description) {
      const data = await gql(key(), SET_DESCRIPTION, { id: issueId, description });
      if (!data.issueUpdate.success) throw new Error(`Linear did not update the description of ${issueId}`);
    },
    /** Set an issue's priority (1 urgent … 4 low): a draft PR that holds the queue is urgent (REQ-POLL-5). */
    async setPriority(issueId, priority) {
      const data = await gql(key(), SET_PRIORITY, { id: issueId, priority });
      if (!data.issueUpdate.success) throw new Error(`Linear did not set the priority of ${issueId}`);
    },
    /** Move an issue proven already done (REQ-LINEAR-30) to its team's first completed-type state. */
    async done(issueId) {
      const apiKey = key();
      const data = await gql(apiKey, TEAM_STATES, { id: issueId });
      const target = data.issue.team.states.nodes.find((s) => s.type === 'completed');
      if (!target) throw new Error(`no "completed"-type state found on the team for issue ${issueId}; not closing it`);
      await gql(apiKey, MOVE_ISSUE, { id: issueId, stateId: target.id });
    },
    /** Move a passing issue to review, never to Done: a gate pass is not a human review (REQ-LINEAR-13). */
    async review(issueId) {
      const apiKey = key();
      const data = await gql(apiKey, TEAM_STATES, { id: issueId });
      const started = data.issue.team.states.nodes.filter((s) => s.type === 'started');
      const target = started.find((s) => /review/i.test(s.name)) ?? started[0];
      if (!target) throw new Error(`no "started"-type state found on the team for issue ${issueId}; not moving it`);
      await gql(apiKey, MOVE_ISSUE, { id: issueId, stateId: target.id });
    },
  };
}
