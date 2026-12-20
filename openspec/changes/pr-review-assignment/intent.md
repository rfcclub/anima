# Intent: pr-review-assignment

## Raw Request
One pull request collected five reviewers, and some reviewers reviewed far more than others.

## Problem
Outside the work loop every new head added at least one new reviewer on top of everyone holding a change request, so the group grew with each push. Jobs were offered to the whole pool and whoever polled first took them, so the load was uneven.

## Repro steps
1. Open a pull request and let two reviewers request changes.
2. Push a new head, several times.

## Expected
The same two people look at it.

## Actual
The number of reviewers grows with every push.

## Environment
ANIMA pull request review dispatch, current master.

## Desired outcome
Two reviewers per pull request, the least loaded, who stay with it.

## Change
- A new pull request is given to the two least loaded free reviewers; busy ones only when too few are free.
- A new head asks whoever requested changes, or else the same two. Nobody extra.
- A reviewer who does not take the job within the first re-review deadline (15 minutes) gets one stand-in.
- A head nobody takes by the second deadline (45 minutes) is reported to the owner once.

## Constraints
Merging still needs one approval. The work lane's own assignment is unchanged.

## Success Criteria
- A pull request is not offered to a third reviewer unless one of its two is silent.
- New pull requests go to the reviewers with the fewest assignments in the last day.

## Non-goals
Reviewers already holding a change request on an open pull request stay until they review again.
