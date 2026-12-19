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
| key | unique: `kind:repo#issue-or-pr:head:round`, makes a scan idempotent |
| kind | `implement`, `resolve-review`, `review` |
| repo, issue, pr | target; pr is null for a fresh implement order |
| assignee | agent name, set at creation or at claim |
| priority | integer, higher first; the existing issue priority label maps onto it |
| state | `open`, `claimed`, `done`, `dropped` |
| handoff | text, the note the next attempt starts from (bounded) |
| parent | id of the order this one continues, for a handoff chain |
| created_at, updated_at, claimed_at, done_at | timestamps |

Transitions: `open -> claimed` (atomic, by the assignee), `claimed -> done`, `claimed -> open` (a stale claim is released once; the second time it is dropped), `open|claimed -> dropped` (issue closed, PR closed or merged, agent gone, the head changed so the order is superseded, or the order was already taken; the reason is recorded on the order). A handoff is `claimed -> done` plus a new `open` order whose parent is the old one and whose assignee is the same agent. There is no `blocked` and no `checkpointed`.

`claim(id, agent)` is one SQL statement: `UPDATE orders SET state='claimed', assignee=?, claimed_at=? WHERE id=? AND state='open' AND (assignee IS NULL OR assignee=?)`. Zero rows changed means the order was taken or reassigned, and the agent drops it and picks the next one. Orders that any agent may claim (a review-cr order after its claim window, a resolve-review order after the author's agent spent its rounds, an overrun review order, a handed-off order whose agent left) have no assignee and carry a list of excluded agents; their claim is the same statement with the excluded-agent check added; the agent name and the excluded list are bound as parameters (the list is matched with `json_each` over a bound JSON array), never concatenated into the SQL, and the PR author is always excluded from review orders.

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

The scan finds PRs by lane authors that have a change request or unresolved review comment on the current head. For each it creates one `resolve-review` order keyed by (PR, head, review round), assigned to the PR author, with the review text summarised into the handoff field. The author's next `next()` returns it. When the author pushes, the order is `done`. A PR is finished only when CI is green, approvals are present and it is merged; that is checked by the scan, not by the agent.

## 4b. Review lane

The review side uses the same table. A review-cr order is keyed by (repo, PR, head, reviewer), so a new head makes a new order and the same head never makes two (the old per-PR keying produced thousands of repeated jobs).

- Priority: review-cr first (oldest first), then reviews nobody has started, then idle. Idle is a normal state; the scan never invents work.
- Claim window: the holder of the change request gets a short window to claim (2 minutes, accepted by the owner; reviewers pull continuously and a review session takes about two minutes at the median, under ten at the 90th percentile, measured over a week of review sessions). After it, any free reviewer may claim, still at top priority. The PR author never gets the order.
- Completion deadline after a claim (10 minutes, accepted by the owner; just above the p90): past it, or when the claimant stops, the order returns to the queue (the stale-claim recovery of slice 3).
- Overrun rule (owner): when a claimed review passes the 10-minute deadline and the cloud reviewers (Claude Code cloud and the ChatGPT cloud reviewer) have already reviewed the same head, no agent review is needed. A cloud review is recognised without naming the bots: any review posted on that head by an account that is neither an ANIMA agent account (the colony roster) nor the PR author. The cloud reviewers review on their own, so no order is created for them and the order closes as satisfied. Otherwise the PR is probably too large for a plain session and needs a harness, so the order goes to the harness reviewers (Aura and Rina), or to the three VPS reviewers (Vesta, Lila and Samus) when those are free.
- Done when a review exists on the head named by the order; superseded when the head changes (the order is `dropped` with the reason "superseded", and the scan creates the order for the new head).
- The existing rereview_jobs path is replaced by these orders in the migration phase; until then both run and the order wins.

## 5. Scan (the scheduler)

A deterministic function, run by the server every 5 minutes (same pattern as the pulse-anima dispatcher: an interval in the server, a claimed slot name so two ticks cannot overlap, no model call). It does four things:

1. Approved, open issues in the lane with no open order and no open or merged PR: create an `implement` order for an idle author (author choice reuses the existing free-author rule). An implement order is done when its PR opens, so an issue that already has an open PR gets no new order.
2. PRs with feedback on the current head, or that conflict with their base, and no open order for it: create `resolve-review`.
2b. PRs whose head changed while a reviewer holds a change request on an earlier head: create one `review-cr` order per (PR, head, reviewer), as section 4b and the review-lane requirements describe. That order is done when a review exists on the head it names (section 4b).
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

## 12. Rules as they run today (2026-12-19)

This section replaces the earlier text where they differ. It describes what the scanner, the queue and the host verification do now, not a plan.

### Review rounds

- A **round** is one finished resolve-review order on a pull request. An order that ran out of time is continued by the same agent as a new order and is not a round.
- Every agent gets at most 5 rounds on one pull request (`MAX_RESOLVE_ROUNDS`); the count is kept per agent and per pull request, so two agents never share a count. At most one resolve-review order is active for a pull request head at a time, so no tie-break between agents is needed. Agents that took over the pull request have their own 5, and the scanner excludes each agent that has spent them.
- When the author's agent has used its rounds, the next resolve-review order is created open to any other agent: the scanner records the spent agents as excluded for that order. Only when no agent is left is the pull request flagged for a person.
- After a finished order the scanner opens the next one only when something is new: feedback written after the previous order, or a conflict with the base. A pull request waiting for its re-review is not flagged.
- A pull request that cannot merge because it conflicts with its base gets an order too, even when it has no open review.
- A pull request with the `hold` label is skipped entirely: no order, and it is not flagged.

### Handoff chains

The handoff chain depth cap still applies (`DEFAULT_MAX_HANDOFF_DEPTH = 5`): an order that would exceed it is dropped with the reason "handoff depth cap" and no continuation is created. This is separate from review rounds, which count finished orders on a pull request.

### Host verification of a resolve-review order

After the session the host checks that the pull request head changed, that no review thread is left unresolved, and that the pull request no longer conflicts with its base. A failed check records the reason on the order (for example "PR head unchanged" or "still has N unresolved review thread(s)") and the order is not done.

Replying to and resolving a thread is an in-process agent tool and only the pull request author's own app identity may resolve a thread. A headless adapter without that tool cannot satisfy the check by itself; closing that gap is a host step after the push (reply with the commit, resolve the threads the push made outdated), tracked separately.

### Cleanup

- A finished or dropped order's workspace is removed by backops. Order worktrees are detached from the branch they were created on, so a later order can fetch the same branch without a "refusing to fetch into branch" failure (this was the largest single cause of dropped orders: 15 of 30 dropped orders in the measured window).
- Leftover trees from before that change were archived and removed once.

### What is not in the order lane

Deciding whether to dismiss an old change request is not an order. It stays a separate, manual decision.
