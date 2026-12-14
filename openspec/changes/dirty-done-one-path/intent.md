# Intent: dirty-done-one-path

## Raw Request

The default branch fails CI after two changes for #841 landed one after the other.

## Problem

Both changes handle a revise that ends done with uncommitted edits. The first one blocks before evidence is read, so
the second one's block, which names the dirty tree and keeps the evidence cause, can no longer be reached and its
test fails. Every pull request is held by the red check.

## Desired Outcome

One path: the work blocks, records the dirty tree, and the block reason carries the evidence cause.

## Users / Actors

- The operator of the work lane.

## Success Criteria

- SC-1: a revise ending done over a dirty tree that was not published is blocked, not counted as a round.
- SC-2: the block reason names the dirty tree and, when nothing verified, why.
- SC-3: the dirty-tree event is still recorded.

## Non-goals

- No change to publishing, to other stop causes or to start-work.

## Constraints

- A lost lease must still end the run as before.
