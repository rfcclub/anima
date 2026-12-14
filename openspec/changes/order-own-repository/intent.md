# Intent: order-own-repository

## Raw Request

Find out why work orders take a whole session and do not finish, and fix it.

## Problem

An order agent works inside a write sandbox whose only writable root is its order directory, but its tree was a
worktree whose Git directory lived in the shared object store, outside that root. In the recorded order sessions the
agent could not commit or merge (the lock files under that directory were refused), and the publish tool could not
push because it stages the branch from a Git directory under the order root that did not exist. Agents spent their
sessions building workarounds.

## Repro steps

1. Prepare an order workspace.
2. In a sandbox whose only writable root is the order directory, run a commit in the order tree.
3. Ask the publisher to push the order branch.

## Expected

The commit is made and the branch is pushed.

## Actual

The commit fails with "Operation not permitted" on a lock file under the shared store, and the push fails because
the Git directory the publisher reads does not exist.

## Environment

The order lane on the current default branch, macOS sandbox.

## Desired Outcome

An order agent can commit, merge the base branch and publish from its tree without any workaround.

## Users / Actors

- Order agents (work lane and resolve-review).
- The host: checkpoint, publisher and cleanup.

## Current Context

The work lane already keeps a separate Git directory under its work root and runs host Git on the author's tree
inside the sandbox. The order lane did neither.

## Proposed Direction

Each order gets its own Git directory under its order root, borrowing objects from the shared store. Host Git on an
order tree runs inside the same sandbox as the agent's tools.

## Scope

- Order workspace preparation, checkpoint, continuation and cleanup.

## Non-Goals

- Which pull requests get an order, review threads and claim labels (separate changes).
- Making the shared store writable to agents.

## Constraints

- One order must not be able to change another order's refs.
- A continuation order still starts from the saved progress of the order before it.

## Success Criteria

- In a sandbox limited to the order directory, commit and merge of the base succeed.
- The publisher stages the order's branch.
- A second workspace can be made for a branch that an older workspace still holds.

## Risks

- Objects borrowed from the shared store could be pruned while in use.
  - Mitigation: the store never expires unreachable objects.
- Orders already running keep the old layout until they finish.
  - Mitigation: cleanup handles both layouts.

## Ambiguities

### Blocking

- None.

### Non-Blocking

- None.

## Assumptions

- Disk use of a per-order Git directory is small because objects are shared.

## Spec Seeds

- WHEN an order workspace is prepared THEN its Git directory is under the order root.
- WHEN the host runs Git on an order tree THEN it runs inside the write sandbox.

## Intent Approval

Status: DRAFT

Approved by:
Date:
