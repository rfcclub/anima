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
WHEN the issue of an open order is closed, or the PR is closed or merged, or the assignee is not in the roster THEN the order is dropped.

### Requirement: finished means merged
WHEN an implement order's PR is opened THEN the order is done, and the PR is tracked by the scan until it is merged or closed.
WHEN the PR has CI green, the required approvals and is merged THEN the scan records it finished and creates no further order for it.

### Requirement: backops never loses work
WHEN backops removes the workspace of a finished order and the branch has commits that exist nowhere else THEN it pushes them to an archive branch before removing anything.
WHEN the branch is already on the remote or has no commits ahead of the base THEN it removes the workspace without an archive branch.

### Requirement: migration is previewable
WHEN the migration script runs without the apply flag THEN it prints the orders it would create and the records it would archive, and changes nothing.
