# Intent: cap review load per reviewer and reviewers per pull request

## Raw Request
The owner wants reviews spread evenly: one reviewer takes at most two pull requests at a time and takes no new one until those are closed, and one pull request is reviewed by at most two reviewers from the main reviewer pool. Today some reviewers are overloaded while others wait.

## Problem
A review job is created per pull request head and any independent reviewer can claim it. Nothing limits how many open pull requests one reviewer holds, and nothing limits how many pool reviewers work the same pull request, so claims cluster on a few reviewers and the same pull request is reviewed redundantly while others sit idle.

## Desired Outcome
- A reviewer in the pool cannot claim a new review job while it already holds reviews on two open pull requests.
- A pull request that already has two pool reviewers (a review on its current head, or a live claim) offers no further job to pool reviewers.
- Reviewers outside the pool (external reviewers and the reviewers run on other hosts) are not counted against either limit and keep their current behavior.
- A reviewer who finishes or whose pull request closes or merges is eligible again on the next poll.

## Scope
The review job claim and eligibility check in the review pipeline, the configuration of the two limits and of which reviewers are outside the pool, and a log line saying why a claim was refused.

## Non-Goals
Changing who authors work, the approval and merge rules, the issue review flow, review content, or deployment.

## Constraints
- Both limits default to off (unchanged behavior) until configured.
- Counting uses data the service already has (work store and review jobs); it must not add a GitHub call per claim.
- A refused claim fails closed and is retried on the next poll; it never drops the review job.
- The work is reviewed on the web as a draft pull request from the first reviewable commit.

## Success Criteria
- With the limit set to two, a reviewer holding two open reviews is refused a third, and is accepted again once one of those pull requests closes.
- With two pool reviewers on one head, a third pool reviewer is refused, while an out-of-pool reviewer is still accepted.
- With both limits unset, claim behavior and the existing review pipeline tests pass unchanged.
- Each refusal writes one log line naming the limit that applied.

## Intent Approval
Status: APPROVED
Approved by: Orca-approved issue rfcclub/anima#823 (orca:approved, worklane), assigned by Aria on the owner's request.
Date: 2026-12-12
