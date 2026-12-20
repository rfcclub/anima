# Intent: a checkpointed work with an open pull request has a path forward

Source issue: `rfcclub/anima#762`.

## Problem

A `checkpointed` work with an open pull request and an unchanged head is never observed by the reconciler's review
cycle. The issue dispatcher treats it as active, `work recover` takes only `blocked` works, and `work retry-revise`
requires an `operator-recovery` event that only a blocked work gets. When the revise job for that head ends (refused,
failed or expired) without a session, the work stays `checkpointed` with a standing change request and no job that
could run: nothing is queued, nothing is blocked, and no operator command applies.

## Desired Outcome

No `checkpointed` work with an open pull request and an unchanged head is left without a path forward.

- When a configured reviewer has a standing change request on the recorded head and no revise job for that work and
  head is queued, claimed or running, the reconciler queues one replacement revise job for it through the outbox, under
  a new idempotency key bound to the failed job.
- There is at most one replacement per head. When the replacement also ends without a session, or the work's caps
  leave no session, the work moves to `blocked` with a reason naming the head and the job, so the existing operator
  recovery applies.

## Scope

- The reconciler's observation of `checkpointed` works with a recorded pull request.
- The outbox operation that dispatches the replacement revise job.
- Focused tests under `__tests__/work`.

## Non-Goals

- Observing moved heads and settling merged or closed pull requests (#647).
- Changing session or time caps.
- Changing the behaviour of `in-review`, `revising` or `blocked` works.

## Constraints

- Nothing is queued while the work lock is held or a session is running.
- The trusted-stop and clean-tree checks of `retry-revise` apply before queueing.
- A job state that cannot be read changes nothing.
- No change in behaviour for `in-review`, `revising` or `blocked` works.

## Success Criteria

- A `checkpointed` work with an unchanged head, a standing change request and a failed revise job gets exactly one
  replacement revise job; a second tick queues nothing.
- With the revise job still queued, claimed or running, nothing is queued.
- When the replacement job also fails, the work becomes `blocked` with a reason naming the head and the job.
- An unreadable job state leaves the work unchanged.
- Without a standing change request, nothing is queued.

## Intent Approval

Status: APPROVED
Approved by: Orca-approved issue rfcclub/anima#762 (worklane).
Date: 2026-12-05
