# Design: a checkpointed work with an open pull request has a path forward

## Components

1. **Observation (`Reconciler.reconcileCheckpointedRevision`)**: `tick()` already visits `checkpointed` works with a
   recorded pull request (#647). After the pull request is read, a moved head, a merged or closed pull request, and the
   review and merge paths return as before; this path only runs on an unchanged, open head.

2. **Terminal job read (`terminalRevise`, `reviseJobEnded`)**: the newest `revise-dispatched` event for the recorded
   head names the job. That job can no longer run when it is expired, completed, or reported without a live claim, or
   when it is queued with a `failed` claim the consumer reported (the refusal this replacement answers). A plain queued
   job waits for its author; an active claim is running; a session of the job that is still open owns the tree. Any of
   those, and any unreadable job, leaves the work untouched.

3. **The replacement (`reconcileCheckpointedRevision`, `dispatchReplacementRevise`)**: the operation is queued only
   under the source work lock, with no open session, and only after the same trusted-stop, clean-tree and recorded-head
   check `work retry-revise` makes. It goes through the outbox under `revise-replace:<work>@<head>:<failed job>`, so
   there is at most one replacement per head; `dispatchReplacementRevise` re-reads the work, the pull request, the
   reviews, the prior job and the checkpoint again before it hands the job to Mesh.

4. **The block (`blockCheckpointedRevision`)**: when the replacement was itself the failed job, or the retained caps
   leave no revise round, the work is blocked with `revision job <id> on head <head> ended without a session;
   recovery required`. That reason names both the head and the job and is not a lane-limit block, so `work recover`
   applies and the operator's own retry follows.

5. **Operator recovery (`awaitingOperatorRetry`)**: a work an operator recovered by hand after its last revision waits
   for `work retry-revise`; the reconciler neither queues a replacement for it nor blocks it again.

## Test Strategy

`__tests__/work/checkpointed-revise.test.ts` uses an in-memory work store, a fake GitHub and a fake Mesh with readable
and unreadable job states. Each scenario from the issue is one test: exactly one replacement with a standing change
request and a failed job; nothing while the job is queued, claimed, running or reported; a block naming head and job
when the replacement fails; nothing on an unreadable job; nothing without a standing change request; nothing while a
session runs or the tree no longer equals the checkpoint; the caps block; and the operator-recovery wait.

## Data and Dependencies

No schema, dependency or configuration change. The replacement reuses the existing outbox, the revise job shape and
the recovery checks.

## Rollback Plan

Revert the reconciler change and the new test; no data migration is involved and existing work records are unchanged.
