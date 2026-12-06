# Intent: Verify acknowledged revise jobs

## Problem

A gateway may return an existing revise job for a reused producer and idempotency key. If the work has moved to a different pull request at the same head, recording the returned job as dispatched without checking its target falsely attributes the older job to the new pull request.

## Desired Outcome

Record a normal revise dispatch only after the returned job is read and its identity matches the current operation. A mismatch or unavailable read leaves the operation pending without creating another job.

## Scope

- Verify the persisted job ID, producer, type, target, work reference, and basic job state before recording a normal revise dispatch.
- Cover same-head pull request replacement, temporary job-read failure followed by recovery, and successful matching dispatches with isolated tests.
- Preserve the existing producer and key binding and retain the acknowledged job ID before the read so retry does not submit a new job.

## Non-Goals

- Change operator-initiated retries, create new idempotency keys, cancel jobs, or repair legacy or expired jobs.
- Read or alter live work stores, services, or configuration.

## Success Criteria

- SC-1: A returned job for a different pull request is never recorded as the new pull request's dispatch and the operation remains pending.
- SC-2: A matching returned job records one dispatch without creating another job.
- SC-3: A temporary read failure leaves the job ID pinned and recovers through a subsequent read without another submission.
- SC-4: A job with an inconsistent work reference or missing required identity/state is not recorded.
- SC-5: A replacement outbox operation is not completed by a lookup started for an earlier operation.

## Constraints and Risks

The gateway must provide a read by ID; read failure delays dispatch acknowledgement rather than guessing. Existing bindings are preserved across retries. Tests use synthetic jobs and isolated stores.

## Intent Approval

Status: DRAFT
