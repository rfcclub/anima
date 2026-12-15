# Review queue with a quota

## Problem
Reviewers were chosen per pull request by recent load, with nothing limiting how many pull requests one reviewer held. The owner specified the rule to use instead.

## Outcome
- Reviewers form one queue. A pull request takes two from the front and they move to the back.
- A reviewer holds at most four pull requests, counting standing change requests and reviews in progress. An approval does not count. A full reviewer is skipped; if nobody is free the pull request waits.
- A pull request has at most two pool reviewers. A landed review adds the label `animareview-<agent>`; two such labels close the pull request to anyone new. Reviewers outside the pool are not counted or labelled.
- A new head goes back to whoever requested changes, above any new pull request, even past the quota. Each pull request is its own job, so one reviewer runs them one after the other.
- A picked reviewer who is free and does not take the job in 10 minutes is replaced by the next in the queue: their label is removed and their change request on an older head is dismissed. Time spent on another review does not count.

## Non-goals
- The work-loop reconciler's own reviewer choice is unchanged.
- No review orders in the work order table.
- No labels are backfilled; earlier reviews are counted from review history.

## Limits
- The quota counts the open pull requests this dispatcher polls, not work-loop pull requests.
- A replaced reviewer's job cannot be withdrawn, so they may still review it later.
- Jobs queued under the old shared key can be reviewed once more after deploy.
