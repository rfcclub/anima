# Intent: order-done-and-base-refs

## Raw Request

Orders that did their work are still not finished; fix it.

## Problem

Two defects in the order lane, seen on the first sessions after orders got their own repository:

- An implement order whose pull request was opened by a GitHub App is never verified done. The open pull request list
  is read with `gh pr list`, which names an app author `app/<slug>`, while the configured actor is `<slug>[bot]`. The
  order is dropped and handed to another session, which repeats the work.
- When the repository source is a working clone, a fetch in an order's tree moves `origin/<base>` back to the
  clone's own stale branch. An agent then reads a conflicting pull request as up to date and never merges the base.

## Repro steps

1. Configure an order author with a GitHub App actor and let its order open a pull request.
2. Let the lane verify the order.
3. With a working clone whose local base branch is behind its origin, prepare an order workspace and run
   `git fetch origin` in the tree.

## Expected

The order is verified done. `origin/<base>` stays the base as it is upstream.

## Actual

"no verified open PR matching" although the pull request is open. `origin/<base>` goes back to the stale commit.

## Environment

The order lane on the current default branch.

## Desired Outcome

A finished implement order is recorded as done, and an order on a conflicting pull request can merge the real base.

## Users / Actors

- Order agents (work lane and resolve-review).

## Success Criteria

- SC-1: an app author from the pull request list compares equal to the configured actor.
- SC-2: a fetch in an order tree never moves `origin/*` to the working clone's own branches.
- SC-3: a reused tree sees the base as it is when the order is prepared again.
- SC-4: a resolve-review prompt says so when the pull request conflicts with its base.

## Non-goals

- No change to the number of resolve-review rounds or handoffs.
- The working clone's own branches are not modified.
