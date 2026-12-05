## Design
Keep the original optional source separately from the existing insertion fallback. For a duplicate, perform a conditional update on the exact active destination row only when source IS NULL. Count actual updates in the migration report. Dry runs remain read-only and report zero writes.

Reconcile the final snapshot within the existing destination transaction before a source database is retired, so late source metadata is not missed; only include writes committed by that transaction in the count. A rollback caused by a graph conflict must not report rolled-back writes.

Fixtures use separate temporary source and destination files, including the dedicated backend CHECK constraints. Test dry run, apply, replay, non-overwrite, missing source and a late source at the retirement fence. The sync key format and remote synchronization are outside this patch.

## Rollback plan
The existing migration snapshots the source and any existing destination before opening the destination for writes. Reverting code does not undo an applied backfill. If an operator needs to undo one, stop writers, preserve the current files and their WAL/SHM files as well as the backups, and inspect isolated copies. Reconcile any later destination writes before choosing whether and how to restore a backup. This change does not run or automate restoration.
