# Spec: work orders

### Requirement: an order is claimed by exactly one agent
WHEN two agents claim the same open order at the same time THEN exactly one claim succeeds and the other receives a failure it can handle by taking the next order.
WHEN an agent claims an order assigned to a different agent THEN the claim fails and the order is unchanged.

### Requirement: the next order is deterministic
WHEN an agent asks for its next order THEN it gets the open order assigned to it with the highest priority, oldest first, or nothing.

### Requirement: an unfinished attempt becomes a new order
WHEN a session ends with work left THEN the host commits only what passes the publish checks, marks the order done, and creates one open order for the same agent whose handoff holds the note and the host's facts, with parent set to the old order.
WHEN the handoff chain for an issue reaches the depth cap THEN the order is dropped with a reason and reported, and no new order is created.

### Requirement: review feedback becomes an order
WHEN a lane PR has a change request or an unresolved review comment on its current head THEN the scan creates exactly one resolve-review order for that PR, head and review round, assigned to the PR author.
WHEN the scan runs again with the same PR state THEN it creates no second order.

### Requirement: the scan is idempotent and needs no model
WHEN the scan runs twice over the same GitHub state THEN the second run creates and changes nothing.
WHEN the scan runs THEN it makes no model call.

### Requirement: dead orders are dropped
WHEN the issue of an open or claimed order is closed, or the PR is closed or merged, or the assignee is not in the roster THEN the order is dropped (a claimed order of an assignee who left is handed off as an open order with no assignee, which any agent may claim).

### Requirement: finished means merged
WHEN an implement order's PR is opened THEN the order is done, and the PR is tracked by the scan until it is merged or closed.
WHEN the PR has CI green, the required approvals and is merged THEN the scan records it finished and creates no further order for it.

### Requirement: backops never loses work
WHEN backops removes the workspace of a finished order and the branch has commits that exist nowhere else THEN it pushes them to an archive branch before removing anything.
WHEN the branch is already on the remote or has no commits ahead of the base THEN it removes the workspace without an archive branch.

### Requirement: migration is previewable
WHEN the migration script runs without the apply flag THEN it prints the orders it would create and the records it would archive, and changes nothing.

### Requirement: a new head after a change request creates a review-CR order
WHEN a PR gets a new head and a reviewer holds a change request on an earlier head THEN the scan creates exactly one review-cr order for that PR, head and reviewer, assigned to that reviewer, in the review lane at the highest priority.
WHEN the scan runs again on the same head THEN it creates no second order for the same PR, head and reviewer.
WHEN the head changes again before the order is claimed THEN the old order is superseded and one order exists for the new head.

### Requirement: the review lane pulls by priority and never blocks
WHEN a reviewer asks for the next review order THEN review-cr orders come first, oldest first, then reviews nobody has started, and when none exist the lane is idle and no order is created to fill it.
WHEN the assigned reviewer has not claimed a review-cr order within the claim window THEN any free reviewer may claim it, still at the highest priority, and the author of the PR never receives it.
WHEN a claimed review order is not finished within the completion deadline, or its claimant stops, THEN it returns to the queue.
WHEN a claimed review order passes the completion deadline and the head already has a review from an account that is neither an ANIMA agent account nor the PR author (a cloud reviewer) THEN the order closes as satisfied and no further agent review is requested.
WHEN a claimed review order passes the completion deadline and the cloud reviewers have not reviewed that head THEN the order goes to a harness reviewer (Aura or Rina) or to a VPS reviewer (Vesta, Lila or Samus), never to the PR author.
WHEN a review is posted on the head named by the order THEN the order is done.


### Requirement: review rounds are counted per agent and hand over
WHEN a resolve-review order for a pull request finishes THEN it counts as one round for its assignee (implement and review orders are not rounds), and an order that ran out of time and was continued by the same agent does not.
WHEN any agent has used 5 rounds on a pull request (rounds are counted per agent and per pull request) and something new exists (feedback after the last order, or a conflict) THEN the scanner creates the next resolve-review order excluding every agent that has used its rounds, so any other agent may claim it.
WHEN every agent has used its rounds THEN the pull request is flagged for a person and no order is created.
WHEN nothing is new since the last finished order THEN the scanner creates no order and does not flag the pull request.

### Requirement: held and conflicting pull requests
WHEN a pull request has the `hold` label THEN the scanner creates no order and does not flag it.
WHEN a pull request conflicts with its base THEN the scanner creates a resolve-review order for its author even if no review is open.

### Requirement: the host verifies a resolve-review order
WHEN a resolve-review session ends THEN the order is done only if the pull request head changed, no review thread is unresolved and the pull request does not conflict with its base.
WHEN a check fails THEN the order is not done and carries the failing reason.
