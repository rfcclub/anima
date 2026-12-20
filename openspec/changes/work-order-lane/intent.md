# Intent: Work lane revamp: a queue of work orders that agents pull (rfcclub/anima#917)

## Problem

The work lane keeps a state machine per work (queued, running, checkpointed, in-review, revising, blocked, accepted) and a supervisor that tries to resume a stopped work in place. In practice this is the main source of lane stalls:

- A work that stops at a time or session limit becomes `blocked`. Resuming it needs `anima work recover`, which only accepts a work tree whose HEAD equals the recorded checkpoint, with no untracked files. The worker's uncommitted progress is exactly what makes the check fail, so the command cannot recover the works that most need it.
- 123 of the works in the lane database are blocked and cannot start again unless the issue text is edited.
- Every work owns a full workspace. One work directory measured 365 MB, and the lane has 352 work directories, so disk use grows with every attempt and nothing removes finished ones.
- The lane decides what to do with a stopped work, so a failure mode needs new supervisor code each time.

## Desired outcome

The lane is a queue of work orders and nothing else. Agents pull from it. A stopped attempt never gets resurrected; its remaining work becomes a new order.

### Work order

A durable record in a new ANIMA table (not in colony-mesh): id, kind (`implement`, `resolve-review`, `review`), repo, issue, optional PR, assignee, priority, state (`open`, `claimed`, `done`, `dropped`), handoff note, created/updated times, and a unique key per (kind, issue or PR, PR head, review round) so a scan can never create the same order twice.

### Agent flow

1. The agent queries orders assigned to it, ordered by priority, and picks one.
2. Claiming is atomic and writes the assignee. If the order is already assigned to someone else, the agent drops it and picks another.
3. The agent creates a feature branch and works.
4. Finished: the agent cleans up its workspace, opens the PR, marks the order `done`, and pulls the next order.
5. Not finished: the agent writes a handoff note, cleans up, and creates a new order assigned to itself carrying that note. Nothing resumes the old workspace.
6. Review feedback (a change request or comments on its PR): a new order "resolve review for PR #N" is created, assigned in advance to the PR author. It appears in the author's next query.

An implement order is `done` when its PR is opened. A resolve-review order is `done` when the author pushes the fix. A review-cr order is done when a review exists on the head it names, not anywhere in the PR's history. A PR is finished when CI is green, it has the required approvals and it is merged; the scan (below) checks that and opens the next resolve-review order when needed.

### Roles

- **Orchestrator** (Aria inside ANIMA): turns PR feedback and unfinished attempts into well-formed orders, and may write orders on behalf of an agent that cannot.
- **Backops** (Rina inside ANIMA): removes the debris: workspaces of done orders, merged or abandoned branches, dropped orders.
- **Workers**: the existing authors. No supervisor decides their next step.

### Scheduler

A deterministic scan every 5 minutes, no model call. It creates orders for: approved issues with no open order, PRs with change requests or unresolved review comments that have no open resolve-review order for the current head, and it drops orders whose issue was closed or whose assignee no longer exists. A model is used only to write the text of an order.

### Workspaces

Use a single shared object store with git worktrees and a shared package store (pnpm-style or equivalent), not a full clone and install per order. Backops removes a worktree when its order is done or dropped.

### Migration of the existing 123 blocked works

- Blocked work whose PR is still open: create a resolve-review order if the PR has feedback, otherwise nothing.
- Blocked work with no PR but an approved, open issue: create an implement order carrying the old work's handoff note when it has one. Do not reopen the old workspace.
- Everything else: archive the record; keep any branch that has commits.

## Out of scope

- Changing who may approve issues or PRs, the merge rules, or review itself.
- Moving the order store to colony-mesh.

## Related

- #598 (agent work queue: durable jobs, claim, lease, ack) and #599 (work lanes: review and development queues) describe the same direction; this intent narrows it to the work lane and removes the recovery and continuation machinery.
- #629 (one agent-job type) overlaps on the scheduler; the scan above should reuse it if it lands first.
