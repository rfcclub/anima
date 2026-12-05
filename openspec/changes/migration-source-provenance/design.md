## Design
Keep the original optional source separately from the existing insertion fallback. For a duplicate, perform a conditional update on the exact active destination row only when source IS NULL. Count actual updates in the migration report. Dry runs remain read-only and report zero writes.

Reconcile the final snapshot within the existing destination transaction before a source database is retired, so late source metadata is not missed; only include writes committed by that transaction in the count. A rollback caused by a graph conflict must not report rolled-back writes.

Before adding a Hindsight fact mapping, check every destination row for that exact source within the destination transaction. An established mapping to a different row, or a different source already on the matching row, is a provenance conflict: do not overwrite either row, report the conflict, and refuse retirement if the final snapshot remains conflicted. Generic source values can legitimately identify many memories and retain their existing behavior.
The source snapshot is also checked before apply: a Hindsight key on two distinct contents has no unambiguous owner, so apply is refused without writing. A new row is not inserted with a Hindsight key already held by another destination row. The final source snapshot is checked again under the retirement fence.

Backfilling only provenance must not alter the memory's updated_at or recall order. For the known backend timestamp trigger, capture its exact SQL, temporarily remove it, perform the conditional update, and restore it within one SQLite transaction. Reject unknown definitions rather than disabling arbitrary trigger behavior; verify the resulting timestamp and roll back if a different trigger changed it. The transaction also restores the original trigger and row on any error. Other triggers remain enabled.

Fixtures use separate temporary source and destination files, including the dedicated backend CHECK constraints. Test dry run, apply, replay, non-overwrite, missing source and a late source at the retirement fence. The sync key format and remote synchronization are outside this patch.

## Rollback plan
The existing migration snapshots the source and any existing destination before opening the destination for writes. Reverting code does not undo an applied backfill. If an operator needs to undo one, stop writers, preserve the current files and their WAL/SHM files as well as the backups, and inspect isolated copies. Reconcile any later destination writes before choosing whether and how to restore a backup. This change does not run or automate restoration.
