## Architecture

After normal revise enqueue returns an ID, persist the producer/key/ID binding before any further await. Read the job through the same pinned producer session and check the returned ID, producer, type, repository, pull request, head, work reference, claims shape and known state. Reuse the same checks for an already-pinned job. A mismatch or read error remains pending; subsequent retries read the pinned ID rather than enqueueing again.

An immediate SQLite transaction rechecks the work generation, state, target and pending operation's binding after the remote lookup. It records the event and completes that exact operation in the same transaction. If the work or outbox was replaced during the lookup, the earlier response cannot finish the replacement.

The gateway deduplicates on producer and key. This design avoids falsely claiming that a previous operation is the current one, but deliberately does not create a second job or promise recovery from an irreconcilable mismatch.

## Test Strategy

| Scenario | Test | Evidence |
| --- | --- | --- |
| SC-1 | Same-head pull request replacement following a lost response | No event for the replacement, one earlier job, pending diagnostic |
| SC-2 | Existing successful revision dispatches | Matching job records once |
| SC-3 | Unavailable read after enqueue then recovery | ID remains pinned; restart reads it; one job and one event |
| SC-4 | Returned job has an inconsistent work reference | Pending without a dispatch event |
| SC-5 | Outbox target replaced while an earlier job is read | Replacement remains pending and no stale dispatch event is recorded |

Run the identity regressions against the unchanged implementation and the replacement race against the initial pinned-lookup implementation, then against the fix. Run the work and mesh-jobs tests and TypeScript checks without invoking sandbox-exec. Record real results and any pre-existing failures separately from Orca coverage bookkeeping.

## Dependencies and Migration

The existing Mesh job lookup and outbox binding are reused. No schema migration is required.

## Rollback plan

Revert the application change and deploy the previous release through the normal release process. This restores the earlier acknowledgement behavior, including the original incorrect-attribution risk. No database schema needs to be reversed. Existing dispatch events, pinned job IDs, and completed outbox rows remain; rollback does not undo submitted Mesh jobs. Investigate pending or uncertain operations before any manual replay.
