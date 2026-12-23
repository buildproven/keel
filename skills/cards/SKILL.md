---
name: cards
description: 'Turn a spec, PRD, feature idea, or `make`/`ideas` output into small Linear cards that Keel can build unattended: S/M vertical slices, EARS acceptance criteria, Bug/Feature labels, estimates, a `keel` block, dependencies, and `no-keel` on human work. Use when the user asks to plan, break down, decompose, or write issues/cards/tickets for something to build, or to "feed Keel".'
---

# Cards

Keel builds what the card says and nothing else. Card quality is the main cause of
wasted nightly runs (cards already satisfied, human work, impossible as written), so
this skill writes cards a model can finish and a test can prove. It writes Linear
issues; `keel poll` (nightly, or `keel poll --issue <ID> --merge`) builds them.

## Inputs

- The source: a spec or PRD file, a feature description, or the output of `make` or
  `ideas build`. Read it in full.
- The target repo. Read its `keel.json` (`linearProject`, `checks`, `protected`),
  `docs/DESIGN.md` or README, and the code the change touches.

## Steps

1. **Slice vertically.** One observable behavior per card, end to end, small enough
   to build and merge alone (DORA: small batches). Estimate 1–5 only (Keel size S/M).
   Split anything bigger. Order the slices so each merge leaves the product working.
2. **Check each slice is not done already.** Search the code and run the relevant
   tests. Drop a satisfied slice; say why.
3. **Write each card** as a Linear issue in the repo's `linearProject`:
   - Title: the behavior, imperative, ≤ 70 characters.
   - Label: `Bug` (wrong behavior), `Feature` or `Improvement` (new behavior).
   - Estimate: 1–2 (S) or 3–5 (M).
   - Description:

     ~~~markdown
     <one to three lines of context: who needs this and why>

     ## Root cause

     <Bug only: why it happens, with file:line evidence>

     ## Prevention

     <Bug only: the test, check, `keel doctor` line, or skill rule that stops this class recurring>

     Recur class: <the class as `keel report --recur` prints it, for example `test test-load-flaky`>

     ## Requirements

     - REQ-<AREA>-<n>: When <trigger>, the <system> shall <observable response>.

     ## Acceptance

     - [ ] <how a test proves each requirement; name the interface: route, function, CLI, page>

     ```keel
     paths: <globs the change may touch>
     allowEdits: <only an existing test or locked file the card truly must change>
     ```
     ~~~

   Each `keel` line is `key: value` on one line; list globs comma-separated (`paths: src/a.js, test/**`). A YAML
   list (`- src/a.js` on its own line) is rejected and the card is skipped.

   Keep `Root cause` and `Prevention` as headings: a `Word:` line above the first heading is read as a card header.
   In `Prevention`, the `Recur class:` line names the failure class the card should stop, copied from
   `keel report --recur`; every ledger row of its build records it as `prevents`, so a later report can show whether
   the class fell (REQ-LED-23). `keel check-card` warns when a Bug card's `Prevention` has none (REQ-CARD-27).

   Before you name a requirement ID, check that it is free: search the repo's `docs/DESIGN.md` for `**REQ-<AREA>-<n>**`
   (`grep -n 'REQ-GATE-76\*\*' docs/DESIGN.md`). When it is already defined, take the next free number in that area. A
   taken ID makes the builder renumber (BUI-1475 named REQ-LINEAR-36, BUI-2266 named REQ-GATE-76 and -77).
   Use the shape the repo's IDs have (`REQ-<AREA>-<n>` in most repos; a trace test that reads them does not see
   `REQ-SETUP-DRIFT-1` or `REQ-CI-gated`), and put the file that lists them in `paths` when the card adds IDs;
   `keel check-card` fails both (machine-setup BUI-2677 and BUI-2671 stopped blocked on test/trace.test.js).

   Before filing each card, run `keel check-card <card.md>` in the repo on the draft (and `keel check-card <ID>` once
   it is filed) and fix the card until it passes (exit 0). It parses the card as `keel poll` does and lists each exact
   `paths` file that is not on the base and not marked new; mark a file the card creates `<path> (new)`. A card that
   fails it is deferred or skipped by `keel poll`, a night later (32 deferrals across 17 issues by 2026-11-07,
   BUI-1889). Then fix or explain every warning: a `warning:` line names a locked file the fix likely needs in
   `allowEdits`, an existing test that imports a source file in `paths`, an existing test named in `paths` whose edit
   would need the other model family's approval (which one provider's quota can block), or `package.json` (or a
   runner file) when the requirements mention a script, CI, build or test command, or a Bug card's `Prevention` with no
   `Recur class:` line. Add the file to `allowEdits` (or the line to `Prevention`),
   split the card, or say in the card why the fix leaves the file unchanged. Warnings do not change the exit code, but a missed one costs a full
   gate round (BUI-2252).

   A card that only adds tests for existing behavior sets `kind: chore` in its `keel` block (such tests pass on the
   base, so a bug or feature card can never pass red proof) and says "put the new tests in a new test file": existing
   test files are locked, and a builder that edits them fails the gate (BUI-1137 lost two tiers that way).
   A card whose fix is in the tests themselves (a flaky, leaky, or weak test; every `paths` item a test file)
   is `kind: chore` (or `infra`) with each existing test it edits in `allowEdits`, never bug: overlaying the fixed test
   on base carries the fix, so no red proof can fail (BUI-2637, BUI-2662 failed two tiers each; `keel check-card` now
   fails such a bug card).

4. **Mark human work `no-keel`.** Playtests, interviews, approvals, decisions,
   purchases, account or vendor setup, content to write, and anything a test cannot
   check. Write those as plain issues for the founder.
5. **Link order.** Use `blockedBy` for slices that depend on earlier ones.
6. **Report** the cards as a table: ID, title, size, depends on, `no-keel` or not.

## Rules

- A Bug card fixes the root cause, never a symptom, and its `Prevention` lands in the owning tool in the same card
  (or a linked one), so the class does not come back. No root cause yet: investigate first; do not file a guess.
- `keel report --recur` lists failure classes that recur across gates, with the previous window's count. Start a
  prevention card from its top class, and check that the count falls after the merge.
- Name behavior and interfaces; never prescribe the implementation.
- When `paths` names a file the card creates, mark it new: in the `paths` line (`paths: src/**, manifest.json (new)`)
  or in the card text ("the new file `manifest.json`", or `manifest.json` (new)). Never mark an `allowEdits` item new:
  `allowEdits` lists existing files only, and the card is rejected. The one exception is a new workflow file
  (`.github/workflows/*.yml`): list it in `allowEdits` without ` (new)` and leave it out of `paths`, because the gate
  keeps a new workflow locked even when `paths` marks it new (keel REQ-CARD-14, REQ-GATE-71; nightstack deploy.yml,
  2026-12-13). `keel poll` defers a card whose exactly named path is missing on the base and not marked new
  (REQ-LINEAR-44), so an unmarked new file never builds (BUI-1787 and BUI-1788 waited a night that way).
- When a card adds a file that an offline-first page loads (a new `src/*.js` module in a game), list that folder's
  `sw.js` in `paths`: its `ASSETS` must name the new file, or the offline tests fail and the build stops as blocked
  (games BUI-2229, 2026-11-29).
- When a card adds or changes a `package.json` script, list `package.json` in `allowEdits`: Keel locks its scripts, and
  the build stops as blocked without it. Do not list `pyproject.toml` for a console script: only its tool sections are
  locked, and `allowEdits` would open them.
- When the repo has a generated traceability file (such as `docs/TRACEABILITY.md`) that a test keeps in step with
  the tests, add it to `paths`: a card that adds a test must regenerate it, or the build stops as blocked.
- Name a new test file, marked `(new)`, for the bug or feature's regression tests. Without `testFilesCommand` in
  keel.json, an existing test file stays locked, so a card whose only test path already exists stops as blocked
  (`keel check-card`, REQ-CARD-12).
- When one feature is built in more than one product repo, file one parent issue whose `## Requirements` hold the
  shared EARS lines, each on one line and tagged `[shared]` at its end, and file each product card as a sub-issue of
  it that copies every `[shared]` line word for word into its own `## Requirements`, adding only product-specific
  lines. `keel check-card <ID>` fails a sub-issue that drops one (REQ-CARD-26): two cards with their own text drifted
  apart (lifescape BUI-2376 and wanderpage BUI-2377 built daily tool-call counts differently, fix BUI-2760).
- Every requirement has an acceptance line a test can check. If you cannot write one,
  the card is not ready: ask, or mark it `no-keel`.
- Protected paths (auth, payments, migrations, infra) need a held-out-test-friendly
  card: exact inputs and outputs, because Keel auto-merges them only with passing
  held-out tests (DESIGN §9).
- Every card is held-out tested, so name the exact interface a test drives: the command, flag or env
  variable that sets each input (a probe command, a wait shortened by env), the exact output lines, and the exit
  status. A held-out author who must guess the interface writes tests no builder can pass: BUI-1893 failed all
  four tiers on 2026-11-07 because its card said "wait shortened by env" without naming the variable.
- No card larger than M. No card that only says "investigate" or "refactor everything".
- Facts about the market, prices, or vendors cite a source or say `[unverified]`.
