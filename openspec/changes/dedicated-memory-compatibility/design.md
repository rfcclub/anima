# Design
Use a supported direct abstraction on insertion. Validate an explicitly supplied abstraction against the backend's accepted values before updating so invalid values fail atomically. Keep provenance in existing source and tags.

Pass the selected bank into source lookup. Both sinks use the same lookup and return identifiers scoped to that bank. Preserve old unqualified identifiers as bank-agnostic compatibility entries; an unqualified identifier cannot prove its original bank. Qualified entries take precedence over legacy entries. Write source keys as hindsight:<bank>:<id> and retain the original ID in sync metadata. Existing components are not escaped within this representation.

Verify using temporary SQLite databases with the backend's memory type and abstraction constraints. Test actual migration, replay, abstraction updates, both sink lookups, and cross-bank behavior. Fetches are fakes; no live database or service is involved.

## Rollback plan

This change does not introduce a schema migration, but an operator may use the corrected import to write persistent records. Before applying an import, the operator should quiesce writers and take consistent SQLite backups of both source and destination; validate the backups before resuming writes. Keep the pre-import backups separate from the active stores.

If rollback is needed, stop the import and all synchronization writers first, and preserve a second consistent backup of the current destination. Revert the application release with synchronization still disabled: the older sync code does not correctly recognize bank-qualified keys and could insert duplicates. Validate both backup copies and compare any writes made after the first snapshot on an isolated copy. A restore, if needed, must be chosen by the operator after reconciliation; do not overwrite the active store or discard later writes merely by reverting code. Re-enable synchronization only with a version that recognizes the stored key format.
