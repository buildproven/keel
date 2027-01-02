# Keel

**Ship AI-written code you can trust: tests decide, not the model.**

The deterministic merge gate for AI-written code:

- **Proof, not opinion**: for a fix or feature, new tests must fail on the base and pass on the head, checked on the
  exact PR head Keel enables auto-merge for.
- **Rules the agent cannot edit**: tests and policy are locked, and policy is read from the base commit.
- **Escalate on failure**: each card starts at the cheapest tier your own ledger shows pays off (higher for large or
  protected cards) and moves up only when an attempt fails.

Keel drives the coding agent you already use (Claude Code, Codex, or any CLI) through a loop:
build → **deterministic gate** → escalate only on failure → PR with evidence → auto-merge when tested and reviewed.
No model grades its own work: code decides pass or fail.

```
card / Linear issue ──▶ keel run ──▶ worker (cheapest tier that pays off) ──▶ keel gate ──┬─ pass ─▶ PR with evidence ─▶ auto-merge
                                       ▲                                                   │
                                       └──── one tier up, with only the trimmed failure ◀──┘ fail
```

## Why it is worth it

Real use in the author's repos, 30 days to 2026-10-20 (`keel report --value`), and two controlled comparisons:

| Measure                                                        | Keel                             | Comparison                                  |
| -------------------------------------------------------------- | -------------------------------- | ------------------------------------------- |
| Merged changes whose lines a later `fix:` changed, or reverted | **6 of 91 (7 %)**                | 81 of 358 (23 %), other changes, same repos |
| SWE-bench Verified, 30 tasks (`bench/swebench/`)               | **28/30 resolved**, $8.95        | 25/30, $10.36, plain Claude Code (Opus)     |
| Tampering cases caught by the gate before review               | **35 of 35**                     | —                                           |
| Matched pilot (16 pairs, `docs/PILOT.md`)                      | 16/16 accepted, 0 review defects | 14/16, 2 review defects, plain Claude Code  |

"Later fixed" uses `git blame`: a `fix:` commit counts against a change only when it rewrites lines that change wrote
(docs and lockfiles left out), the same rule for both sides.

What it does not do yet, measured the same way since 2026-10-14:

- **Cost**: ≈ $3.11 list price per accepted card, failed attempts and reviews included. On the SWE-bench tasks the
  cheapest tier passed 22 of 30; on the author's real backlog it passes about 1 in 4, so the ledger routes most cards
  straight to the top tier and the cost is close to running that tier alone. Routing saves money where cheap models
  can do the work, and finds out when they cannot.
- **Autonomy**: a human still touched 33–39 % of the issues `keel poll` ran (target under 5 %), mostly cards the
  builder stopped as blocked.

**Built-in quality.** The gate checks, with no model in the loop:

- **Regression proof**: the base is green; the new tests fail on the base and pass on the head.
- **Locked verification**: existing tests, runner configs, `keel.json`, CI, and `package.json` scripts cannot change
  unless the card allows it. Rules come from the base commit, never from the change under test.
- **No bypasses**: no lint-disable, `any`, ts-ignore, type-ignore, skip/only markers, or hook skipping added.
- **Scope**: only the files the card allows.
- **Held-out tests** for larger cards, written by hand or by a configured author tier (`heldOutAuthorTier`, best a
  different model family), and never shown to the builder.
- **Cross-model review** (on by default): a model of the other family reads the card and diff; a finding of
  `medium` or higher (`reviewBlock`) on a changed file blocks. When that reviewer is out of quota, the strongest tier of another
  family reviews instead (`reviewFallback`, default on), and the receipt and `keel/gate` status say so. Keel records review tokens per
  provider family across all sessions; with a `reviewWindows` budget, `keel gate` prints the tokens left and a nearly used window goes to the
  fallback first. A re-gate of a small doc-only change runs at a lower reviewer effort (`lightReview`).
- **Optional**: mutation testing on changed files and named acceptance commands.

**Token efficiency.**

- **Learned routing**: per repo, Keel starts at the cheapest tier that pays off. Cheap-first only saves when cost ≤
  pass rate × the cost one tier up, so Keel reads its own ledger and skips a tier that does not pay. It tries that
  tier first again after 10 skipped runs.
- **Escalation on evidence only**: the next tier gets the trimmed gate failure plus one repair line per rule, not a
  re-prompt.
- **Cheap failures**: a worker that finds the card impossible writes `KEEL_BLOCKED` and stops. Keel parks the card
  instead of paying for stronger models to game the gate.
- **Spending limits**: on a Claude or Codex subscription, `planLimits` stops unattended work at a share of the plan's
  5-hour and weekly windows; with an API key, a daily dollar ceiling per repo (`dailyBudgetUsd`) and a per-card cap (`cardBudgetUsd`).
- **Lean workers**: no MCP servers or skill listing, targeted checks only, and the green base is cached per day.

**Speed and autonomy.** `keel poll` turns a Linear project into a queue. It picks the next issue in priority and
dependency order (an issue waits for the issues that block it, and for open branches that change the files its card names), builds it, and comments the result. It moves a pass to
review, and with `--merge` enables GitHub auto-merge of exactly the certified commit. It posts the `keel/gate` status on
that commit; make `keel/gate` a required check, and a later push cannot merge until the gate passes on it.
Work the agents find on the way is not lost: the builder lists out-of-scope work in `KEEL_FOLLOWUP`, and
non-blocking review notes count too. `keel poll` files them as Low issues in the same project (at most
`followUpsPerDay`, default 20, and `followUpOpenMax`, default 8 unbuilt follow-ups per project), and the loop builds them like any other issue. Before filing, it drops a finding whose
cited line the base has since changed; a follow-up of a still-open issue waits for it, and one on a locked file names
that file in `allowEdits`. At `followUpHoldAt` (default 200) unarchived issues in the Linear workspace, filing stops and
the rest wait in the queue, so found work never fills the workspace to Linear's 250-issue limit.

## Quick start

Needs Node ≥ 24, git, and a logged-in `claude` or `codex` CLI (`gh` for PRs).

```bash
git clone https://github.com/buildproven/keel && cd keel && npm ci && npm link   # not on npm yet
cd your-repo
keel init                          # detects the project; proposes keel.json (JS, Python, Go, Rust, Ruby, Make, Terraform)
git add keel.json && git commit -m "chore: add keel.json"
keel doctor --base HEAD            # every check must be green on base before a card can pass
keel run cards/BUG-1.md --pr       # build, gate, escalate; open a PR of the certified commit
keel report --value                # is it paying off?
```

A card is a short markdown file (or a Linear issue):

```markdown
# BUG-1: Totals ignore refunds

kind: bug
size: S
paths: src/billing/**, test/billing/**

## Requirements

- REQ-BILL-4: When an order has a refund, the invoice total shall subtract it.
```

`kind` (bug, feature, refactor, ui, infra, chore) and `size` (S, M, L) are required. `paths`, `allowEdits`,
`acceptance`, and `heldOut` are optional; M/L bug and feature cards need held-out tests; by default the strongest tier of the other family writes them (`heldOutAuthorTier`, `null` = off).

## Commands

| Command                                                                   | What it does                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keel init`                                                               | Propose `keel.json` from the project's marker files                                                                                                                                                                                                         |
| `keel doctor --base <ref>`                                                | Run install and every check on a clean base; show merge readiness                                                                                                                                                                                           |
| `keel gate [--base <ref>] [--card <card>] [--author <family>] [--status]` | Gate the committed HEAD against origin's default branch; card from commit types if none; reviewer of another family than the author; JSON receipt; a `timing` line and `IMPROVE:` lines for slow or slowing stages; `--status` posts `keel/gate` on HEAD    |
| `keel run <card \| ISSUE-ID> [--pr \| --merge]`                           | Build a card or one Linear issue: learned start tier, escalate on failure                                                                                                                                                                                   |
| `keel ship <repo> [<branch>...]` (`add`, `status`)                        | Merge ready branches as one train: one `keel gate --status`, one PR and one CI run for all of them; bisects a failing train to its culprit; `keel ship add` queues a branch with its card and PR text                                                       |
| `keel poll [--project <name>] [--limit N \| --issue ID]`                  | One pass of the Linear loop (needs `LINEAR_API_KEY`, else `LINEAR_BUILDPROVEN_KEY`)                                                                                                                                                                         |
| `keel check-card <card \| ISSUE-ID>`                                      | Check a card before it is built: it parses as `keel poll` reads it, and each exact path is on base or marked `(new)`; exits 1 with the fix                                                                                                                  |
| `keel report [--value] [--dora] [--escaped] [--scope] [--recur]`          | Cost, tiers, time; value against your baseline; DORA; escaped-defect list; test scope per repo with the scoped gates the nightly run caught missing a red test; failure classes that recur across gates, to prevent at their source                         |
| `keel audit [--limit N]`                                                  | Re-review merged PRs that only a fallback reviewer saw, with the reviewer that was out; findings join the found-work queue                                                                                                                                  |
| `keel test`                                                               | Run the test command inside a machine-wide gate slot, so builders' test runs queue with the gates                                                                                                                                                           |
| `keel nightly`                                                            | Run the whole suite on origin's default branch in a gate slot; red files that pass alone are flaky (no card); a real red is bisected from the last green night to its first bad merge and filed as one Bug card that names the scoped gates that skipped it |
| `keel clean [--force \| --auto]`                                          | List parked worktrees; `--force` removes the clean ones; `--auto` (also run before every `run` and `poll`) the finished ones                                                                                                                                |

Unattended use (launchd, many repos, exit codes): `docs/UNATTENDED.md`. Design and every requirement with its
test: `docs/DESIGN.md`.

## Config (`keel.json`)

Keys: `checks`, `testCommand`, `testFilesCommand`, `heldOutCommand`, `testScope`, `regressionTests`, `fullSuitePaths`,
`fullSuiteOverFiles`, `quarantine`, `testGlobs`, `protected`, `verificationPaths`, `bypassAllow`,
`heldOutRequired`, `heldOutAuthorTier`, `shareDirs`, `workerEnvAllow`, `linearProject`, `dailyBudgetUsd`, `planLimits`,
`cardBudgetUsd`, `learnStart`, `acceptance`, `install`, `generated`, `mutation`, `review`, `reviewBlock`, `reviewFallback`, `approveAllowEdits`, `fixLowFindings`, `reviewWindows`, `lightReview`, `smoke`, `tiers`, `startTier`,
`maxAttempts`, `workerTimeoutSec`, `failureTailChars`, `claudePermissionMode`, `workerArgs`. Unknown keys are errors.
Defaults: `src/config.js`.

| Key              | Default | Effect                                                                                                                                                                                                                                              |
| ---------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fixLowFindings` | `false` | `true` gives a passing `bug` or `feature` attempt one corrective turn on its non-blocking review notes before it is accepted                                                                                                                        |
| `quarantine`     | `[]`    | `{ "file", "card", "until": "YYYY-MM-DD" }` entries, read from base: a head test step that fails on its run and its retry only in listed files whose `until` is today or later passes marked `quarantined`; `keel doctor` fails on an expired entry |

`testScope`, `regressionTests`, `fullSuitePaths` and `fullSuiteOverFiles` set which tests a change needs: the full suite on a trigger (a changed lockfile, more than 50 changed paths, …), else the tests the change reaches (DESIGN §6.7). What the head test step runs (the `checks` entry whose command is `testCommand`, or `regression-on-head`):

- `full` (a trigger, `testScope: "full"`, or no `testFilesCommand`): `testCommand`, the whole suite.
- `runner` (`testScope: "runner"`): `testCommand`, which scopes itself by `KEEL_CHANGED_PATHS` (below).
- `affected` (`testScope` null or `"affected"`): `testFilesCommand` with the affected test files only: the changed tests, the base tests that reach a changed path, and the `regressionTests` globs. With no such file, no command runs and the step passes with `ran: false`. The REQ-GATE-18 retry and the load-flaky rerun run the same scoped command.

The receipt's `test` result has `scope` (`{ mode: "affected", files }`, `{ mode: "runner", paths }`, or `{ mode: "full", trigger, path }`), the stage line ends `(scope: affected, 2 files)`, each `gate-times.jsonl` row has `scope: "<mode>"`, and a passing `keel/gate` status reads `passed; scope: full (full-suite-path: package-lock.json); review by …`. CI can skip its own test run only on `scope: full`; after a scoped gate it runs the whole suite. In affected scope the red proof runs only the new test files on base when a `node --test` glob of `testCommand` matches them, or, for another runner, when the scoped run's output names them.

The test command also gets the scope:

When no full-suite trigger holds, every gate run of `testCommand` or `testFilesCommand` gets `KEEL_CHANGED_PATHS`: each path the change adds, modifies, deletes, or renames (both sides), from the merge base, sorted, one per line. On a trigger, with more than 64 KiB of paths, or with a newline in a path, it is unset, and the receipt's `test` result says why (`changedPaths: "unset"`, `changedPathsReason`); otherwise it holds the count (`changedPaths: 5`). Checks, `install`, `acceptance`, `mutation`, held-out runs and `keel test` never get it, nor a value from the shell that started Keel. A repo that scopes its suite by it (`testScope: "runner"`) keeps the scope rule in a file the gate locks (the runner file, or `verificationPaths`), so a candidate cannot narrow its own gate, and runs everything when the variable is unset.

`keel doctor` prints the scope the repo's gates use, with the reason: `INFO test scope: full (no testFilesCommand)`, `runner (…)`, or `affected (…)`.

A `keel ship` train of two or more branches asks for the full suite (`testScope: full` on its card): each branch passed its gate on its own affected tests only. With `testScope: "runner"` it does not: the repo's runner scopes the train by every path its branches change.

While the newest `keel nightly` of a repo is red and names its fix card, the repo's queue waits for that fix: `keel poll` builds only the fix card (and the issues it waits on) and prints `keel poll: held: …`; `keel ship` exits 4 unless the train is only the fix branch `keel/<ID>`. `keel ship --red-main <repo>` ships anyway. A green night, or the fix card closed (for the poll), ends the hold.

`generated` maps a committed build output to the command that builds it (`{"dist/mcp.mjs": "npm run bundle"}`): when it is the only file two branches conflict in, `keel ship` rebuilds it on the train instead of skipping the branch.

Optional `priceInPerM` / `priceOutPerM` / `priceCachedPerM` (USD per million tokens; the last for cache reads) on a tier let `keel report --value` show what the same tokens would have cost at the top tier.

Default tiers: Sonnet 5.5 high → Opus 5.5 high → Codex gpt-6.2-sol high. Any CLI works as a tier
through the `exec` provider.

## How it compares

| Tool type                                | What it gives                        | What Keel adds                                                                |
| ---------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------- |
| Claude Code / Codex / Cursor agents      | A strong builder                     | An independent, deterministic gate and per-attempt model choice from evidence |
| Issue-to-PR orchestrators (Symphony, …)  | Tracker polling, workspaces, retries | A gate that decides, learned routing, dependency order, evidence in the PR    |
| Review bots (CodeRabbit, Greptile, …)    | A model's opinion of a diff          | Counterfactual test proof and locked verification; review is one stage        |
| Model routers (Martian, OpenRouter Auto) | A model chosen per request           | A model chosen from verified results: start tier learned from gate outcomes   |
| TDD hooks (TDD Guard)                    | Test-first nudges during editing     | A check of the finished commit, from the base commit's policy                 |

## Safety

Keel is not a sandbox: workers and checks run with your user's rights. Run it without production secrets. Keel
strips secret-looking variables from workers and checks, never passes card text to a shell, never pushes to the
default branch, and never deploys. Trust model: `docs/DESIGN.md` §6.5.

## Skills for Claude Code and Codex

`skills/keel` (build a card or issue through Keel) and `skills/cards` (turn a spec into small Linear cards Keel can
build) teach an agent to drive Keel. From the Keel clone, link each one (`<name>` is `keel` or `cards`):

```bash
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/<name>" ~/.claude/skills/<name>   # Codex: ~/.agents/skills/<name>
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).

MIT licensed.
