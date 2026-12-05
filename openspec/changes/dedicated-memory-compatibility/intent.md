# Dedicated memory compatibility

## Problem
The migration and synchronization paths write an abstraction value rejected by the dedicated backend's schema. The synchronization key also omits the source bank, so it cannot recognize previously synchronized bank-qualified records correctly.

## Desired outcome
Migration, updates and synchronization work with the backend's constrained schema, preserve existing records, and recognize source keys in the selected bank.

## Scope
- Exercise backend column constraints with isolated databases.
- Correct insert and update paths and source-key handling in both sync sinks.
- Preserve compatibility with older unqualified source keys.

## Non-goals
- Running a migration on deployed databases, changing runtime configuration, or deploying.
- Rewriting existing records to infer their bank.

## Success criteria
- SC-1: Migration and dedicated sync succeed against the constrained schema and remain idempotent.
- SC-2: Valid abstraction updates succeed and unsupported values fail without changing the record.
- SC-3: Sync recognizes legacy qualified keys by the selected bank and a colon-free fact ID, writes unambiguous versioned keys, and rejects a selected-bank remainder containing a colon.
- SC-4: Existing unqualified source keys continue to prevent duplicate imports.

## Limits
Old unqualified keys carry no bank identity; treating them as previously imported avoids duplicate writes but cannot distinguish banks sharing that old key. Legacy qualified keys do not encode component boundaries. Lookup assumes their fact IDs contain no colon: if an older writer used colon-bearing IDs, a longer selected bank can give the same bytes a different interpretation, and the key alone cannot prove its origin. A selected-bank remainder with a colon requires manual reconciliation.

## Intent approval
Status: DRAFT
