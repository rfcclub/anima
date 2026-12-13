# Intent: rereview-targeted-job

## Raw Request

Pull requests stay in "changes requested" after the fix is pushed and approved by others; find out why the review
lane does not get them re-reviewed.

## Problem

A new head gets one review job that any configured reviewer may claim, with at most two slots. GitHub keeps a change
request until the reviewer who wrote it reviews again. When two other reviewers fill the job, the pull request stays
blocked. The only thing that asks the right reviewer is a mesh text message, which nothing is bound to act on.

## Repro steps

1. A configured reviewer requests changes on a pull request outside the work lane.
2. The author pushes a fix, and the job for the new head is claimed by two other reviewers.

## Expected

The reviewer whose change request stands gets a review job for the new head that only they can take.

## Actual

The pull request keeps "changes requested" until somebody asks that reviewer by hand.

## Environment

Pull request review dispatch on the current default branch.

## Desired Outcome

A fixed pull request is re-reviewed by whoever is blocking it, without a person stepping in.

## Success Criteria

- SC-1: a standing change request on an earlier head produces a one-slot job for that reviewer only, on the new head.
- SC-2: the general job for that head excludes that reviewer and asks for one fresh reviewer fewer, never none.
- SC-3: an earlier approval, or a change request on the current head, changes nothing.
- SC-4: when the review list cannot be read, or the targeted job cannot be queued, the general job is unchanged.

## Non-goals

- No review is dismissed or edited.
- Work-lane revisions dispatched by the work reconciler are not changed.
