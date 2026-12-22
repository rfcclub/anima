# Design: work orders

Status: updated 2026-12-19 to the rules the order lane runs today (section 12 supersedes any earlier section that differs). Intent: rfcclub/anima#917. Naming: the repository already calls issue slices "work order #N S1"; in this change **order** means a row in the new `orders` table.

## 1. What stays, what goes

Stays (the part that makes a worker useful): the executor and session runner, workspace setup, host publish checks and secret scan, the PR opening step, review dispatch, and the review-feedback reader.

Goes, in the last phase: the per-work state machine and everything that exists to repair it (`recover`, the checkpointed/blocked continuation in the dispatcher, the stop classifier's resume decisions, the supervisor lock, the per-work caps allowance). A stopped attempt is not repaired; it is replaced by an order that carries a handoff note.

## 2. Data model

New table `orders` in the work database (separate from `works`, which stays read-only history until phase 4):

| column | meaning |
| --- | --- |
| id | text primary key |
| key | unique: `kind:repo#issue-or-pr:head:<round or reviewer>` (`reviewer` for `review-cr` orders, `round` for the other kinds), makes a scan idempotent |
| kind | `implement`, `resolve-review`, `review` |
| repo, issue, pr | target; pr is null for a fresh implement order |
| assignee | agent name, set at creation or at claim |
| excluded_agents | nullable JSON array of lowercase agent names that may not claim the order (for example the PR author on review orders) |
| priority | integer, higher first; the existing issue priority label maps onto it |
| state | `open`, `claimed`, `done`, `dropped` |
| handoff | text, the note the next attempt starts from (bounded) |
| parent | id of the order this one continues, for a handoff chain |
| created_at, updated_at, claimed_at, done_at | timestamps |

Transitions: `open -> claimed` (atomic, by the assignee or by any non-excluded agent when `assignee` is null), `claimed -> done`, `claimed -> open` (a stale claim is released once; the second time it is dropped), `open|claimed -> dropped` (issue closed, PR closed or merged, agent gone, the head changed so the order is superseded, or the order was already taken; the reason is recorded on the order). A handoff is `claimed -> done` plus a new `open` order whose parent is the old one and whose assignee is the same agent. There is no `blocked` and no `checkpointed`.

`claim(id, agent)` is one SQL statement: `UPDATE orders SET state='claimed', assignee=?, claimed_at=? WHERE id=? AND state='open' AND (assignee IS NULL OR lower(assignee)=lower(?)) AND (excluded_agents IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(orders.excluded_agents) WHERE typeof(value)='text' AND lower(trim(value))=lower(?)))`. Zero rows changed means the order was taken, reassigned, or excludes that agent, and the agent drops it and picks the next one. The same statement covers both assigned orders and orders that any non-excluded agent may claim (a review-cr order after the scan clears its assignee following the 2-minute claim window in section 5 step 2c, a resolve-review order after the author's agent spent its rounds, an overrun review order, a handed-off order whose agent left). The agent name and the `excluded_agents` JSON array (bound on write and read via `json_each(orders.excluded_agents)`) are always bound parameters, never concatenated into the SQL, and the PR author is always excluded from review orders. (In the live `work_orders` table, `src/work/order-queue.ts` also guards `json_each` with `json_valid(excluded_agents)` to support legacy comma-delimited rows.)

## 3. Agent flow

1. `next(agent)`: the open orders assigned to the agent, highest priority first, oldest first. Deterministic; the model is not asked to choose among rows.
2. `claim`; on failure take the next row.
3. Create the feature branch and a git worktree for the order, run the existing session.
4. Outcomes of a session, written by the host, not by the model:
   - **PR opened and host checks pass**: workspace cleaned, order `done`.
   - **Limit reached or session ended with work left**: the host commits what passes the publish checks on the order's branch (this is the continuation commit that exists today), the agent's last message becomes the handoff note, a new order is created for the same agent with that note, the old one is `done`.
   - **Hard failure with nothing usable** (no commit, no note): order `dropped` with a reason; the scan may create it again, at most twice per issue and head, then it stays dropped and is reported.
5. Next order.

## 4. Review feedback

The scan finds PRs by lane authors that have a change request or unresolved review comment on the current head. For each it creates one `resolve-review` order keyed by (PR, head, review round), assigned to the PR author, with no model call: the scan either omits `handoff` or populates it with bounded raw review text. Any model-written summary of the review text is written by a separate step after the scan (for example by the orchestrator). The author's next `next()` returns it. When the author pushes, the order is `done`. A PR is finished only when CI is green, approvals are present and it is merged; that is checked by the scan, not by the agent.

## 4b. Review lane

The review side uses the same table. A review-cr order is keyed by (repo, PR, head, reviewer), so a new head makes a new order and the same head never makes two (the old per-PR keying produced thousands of repeated jobs).

- Priority: review-cr first (oldest first), then reviews nobody has started, then idle. Idle is a normal state; the scan never invents work.
- Claim window: the holder of the change request gets a short window to claim (2 minutes from `created_at`, accepted by the owner; reviewers pull continuously and a review session takes about two minutes at the median, under ten at the 90th percentile, measured over a week of review sessions). Once that window passes while the order is still `open`, the scan clears `assignee` and records the excluded agents (section 5, step 2c; taking effect on the next scan tick), after which any free reviewer may claim it, still at top priority. The PR author never gets the order.
- Completion deadline after a claim (10 minutes, accepted by the owner; just above the p90): if the claimant stops before the deadline, the order returns to the queue (the stale-claim recovery of slice 3). Once a claimed review order passes the deadline, the overrun rule below applies first instead of returning the order unconditionally to the queue.
- Overrun rule (owner): when a claimed review order passes the 10-minute deadline, check first whether the cloud reviewers (Claude Code cloud and the ChatGPT cloud reviewer) have already reviewed the same head. A cloud review is recognised without naming the bots: any review posted on that head by an account that is neither an ANIMA agent account (the colony roster) nor the PR author. The cloud reviewers review on their own, so no order is created for them: if such a review is present on that head, the order closes as satisfied and does not return to the queue. Otherwise (no cloud review on that head), the PR is probably too large for a plain session and needs a harness, so the order returns to the queue restricted to a harness reviewer (Aura or Rina) or a VPS reviewer (Vesta, Lila or Samus) when those are free, never to the PR author.
- Done when a review exists on the head named by the order; superseded when the head changes (the order is `dropped` with the reason "superseded", and the scan creates the order for the new head).
- The existing rereview_jobs path is replaced by these orders in the migration phase; until then both run and the order wins.

## 5. Scan (the scheduler)

A deterministic function, run by the server every 5 minutes (same pattern as the pulse-anima dispatcher: an interval in the server, a claimed slot name so two ticks cannot overlap, no model call). It does six things:

1. Approved, open issues in the lane with no open order and no open or merged PR: create an `implement` order for an idle author (author choice reuses the existing free-author rule). An implement order is done when its PR opens, so an issue that already has an open PR gets no new order.
2. PRs with feedback on the current head, or that conflict with their base, and no open order for it: create `resolve-review`.
2b. PRs whose head changed while a reviewer holds a change request on an earlier head: create one `review-cr` order per (PR, head, reviewer), as section 4b and the review-lane requirements describe. That order is done when a review exists on the head it names (section 4b).
2c. Open `review-cr` orders that still have an `assignee` and whose 2-minute claim window has passed (`created_at` is more than 2 minutes old, taking effect on the next scan tick): clear `assignee` and record the excluded agents (including the PR author), leaving the order `open` at top priority so any free reviewer may claim it (section 2 and section 4b).
3. Orders whose issue is closed or whose PR is closed or merged: `dropped`. Orders whose assignee is not in the roster: an open one is `dropped`; a claimed one is handed off (section 2: `claimed -> done` plus a new open order with no assignee), so any agent may claim it.
4. Orders `claimed` for longer than the session limit with no session activity: back to `open`, same assignee, once; a second time `dropped`.

The orchestrator role (Aria in ANIMA) owns the text of orders and the cases the scan cannot decide (for example a PR whose feedback is a design disagreement). It uses the same table and the same `create` function; there is no second path.

## 6. Backops

A second deterministic job (hourly), run under the backops agent (Rina in ANIMA) for the cases that need judgement:

- remove the worktree of an order that is `done` or `dropped` when its branch is on the remote or has no commits ahead of the base;
- if the branch has commits that exist nowhere else, push them to a `archive/order-<id>` branch first, then remove;
- delete merged work branches the lane created;
- report anything it refuses to remove.

Nothing outside the lane's own directory is touched.

## 7. Workspaces

One bare object store per repository under the lane directory; each order gets `git worktree add` from it. Dependencies come from one shared package store (pnpm-style hard links, or a content-addressed store) instead of a per-order install. The expected cost of an order is the changed files plus links, not a full clone.

## 8. Migration of the old works

A one-off script, dry run first, printing what it would do:

- blocked work with an open PR that has feedback: one `resolve-review` order;
- blocked work with no PR, issue still approved and open: one `implement` order whose handoff is the old work's last note if one exists; the old workspace is not reused;
- everything else: archive the record; keep any branch that has commits.

## 9. Phases

1. Table, `create/next/claim/done/handoff`, the scan for implement orders, a feature flag; new issues only, old lane keeps running for existing works.
2. `resolve-review` orders and the PR-finished check.
3. Backops job and shared workspaces.
4. Migration script, then removal of the old machinery.

Each phase merges on its own and leaves the lane working.

## 10. Risks

- Two lanes at once during phases 1-3: an issue must have exactly one owner. The scan skips any issue that has a live work in the old table.
- Handoff quality: a bad note makes the next attempt repeat the first. Mitigation: the note is the agent's last message plus the host's own facts (commits made, files changed, test result), not the model's summary alone.
- Churn: a task that never finishes would hand off forever. Mitigation: a handoff chain depth cap (default 5); beyond it the order is `dropped` and reported.
- The scan creating orders from stale GitHub data. Mitigation: it rereads the issue or PR just before creating and relies on the unique key.

## 11. Open questions

- The overrun rule trusts any review on the head from an account that is neither a roster agent nor the PR author. A reviewer pointed out that this lets an unrelated account suppress the agent review of a pull request. The owner accepted this rule; narrowing it to an explicit list of known cloud reviewer accounts is the alternative, and it stays an owner decision.

- Should `review` orders (reviewing someone else's PR) live in the same table, or stay on the mesh review queue for now? The draft keeps them out of scope for phases 1-3.
- The depth cap and the retry cap are guesses; set them from the first week of data.

## 12. Rules as they run today (2026-12-20)

This section replaces the earlier text where they differ. It describes what the scanner, the queue and the host verification do now, not a plan.

### PR check loop (#1135, owner 2026-12-20)

- Every open pull request whose author maps to a known agent and that does not carry the `hold` label keeps **exactly one active check order** (`resolve-review`). When a check settles, the runner queues the next check order at the tail of the queue (`reviewRound` + 1). The scan fills the gap when a pull request has no active order (first check, or after a crash or a dropped order).
- A check order inspects the pull request and ends in one of:
  - nothing to resolve and no approval: the check passes and the next check order is queued with a backoff (`notBefore` = 5 minutes, `CHECK_NOOP_BACKOFF_MS`), so a pull request waiting for its reviewer does not spend a session every cycle;
  - review without approval: resolve the review, commit, push and resolve the threads; the next check order is queued;
  - out of time: HANDOFF, the replacement order carries the handoff note and continues the check;
  - review and approvals: resolve, push and resolve the threads; the next check order is queued, because the push can invalidate the approval;
  - approved on the current head with nothing left to resolve and every check green (`checksGreen`, re-read from GitHub: pending checks and a failed check read are not green): the host merges under the merge rule (one approval from someone other than the author on the final head, CI green, zero unresolved threads), the check ends and no next check order is queued; the worker takes the next work order. When a check is not green the merge is not attempted and the next check order follows with the no-op backoff.
- A pull request the owner holds (`hold` label) is terminal for the loop: the verifier checks the label itself, does not merge and reports the order terminal; the scan also withdraws an open check order for a held pull request.
- There is no per-agent round cap (`MAX_RESOLVE_ROUNDS` is gone) and the scan never flags a pull request for a person: the check loop keeps cycling until the pull request merges, is closed or is labelled `hold`.
- A check whose session pushed nothing and found a clean head passes without needing a head change. A standing change request, an unresolved review thread, a conflict with the base or a failing check still requires a pushed head that fixes it.
- A pull request that cannot merge because it conflicts with its base, or has a failing check, gets a check order like every other open pull request.
- A pull request with the `hold` label is skipped entirely: no order, and it is not flagged.

### Handoff chains

The handoff chain depth cap (`DEFAULT_MAX_HANDOFF_DEPTH = 5`) applies to implement orders: an implement order that would exceed it is dropped with the reason "handoff depth cap" and no continuation is created. Resolve-review check orders continue through HANDOFF without the cap so the loop does not stop before merge.

### Host verification of a resolve-review order

After the session the host reads the pull request feedback:
- a merged (or closed) pull request ends the loop (the order is done and the runner queues no next check);
- a check with something left to resolve (change request, unresolved thread, conflict, failing check) is done only if the head changed, no review thread is unresolved and the pull request no longer conflicts or fails checks; a failed check records the reason on the order (for example "PR head unchanged" or "still has N unresolved review thread(s)");
- a clean head passes; when its latest review on the head is an approval from someone other than the author, the host merges the pull request (`gh pr merge --squash --match-head-commit <sha>`) and reports the order merged.

Replying to and resolving a thread is an in-process agent tool and only the pull request author's own app identity may resolve a thread. A headless adapter without that tool cannot satisfy the check by itself; closing that gap is a host step after the push (reply with the commit, resolve the threads the push made outdated), tracked separately.

### Cleanup

- A finished or dropped order's workspace is removed by backops. Order worktrees are detached from the branch they were created on, so a later order can fetch the same branch without a "refusing to fetch into branch" failure (this was the largest single cause of dropped orders: 15 of 30 dropped orders in the measured window).
- Leftover trees from before that change were archived and removed once.

### What is not in the order lane

Deciding whether to dismiss an old change request is not an order. It stays a separate, manual decision.
