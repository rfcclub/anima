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
- SC-3: Sync recognizes selected-bank qualified keys, writes qualified keys, and does not match other banks' qualified keys.
- SC-4: Existing unqualified source keys continue to prevent duplicate imports.

## Limits
Old unqualified keys carry no bank identity; treating them as previously imported avoids duplicate writes but cannot distinguish banks sharing that old key. The existing colon-delimited source representation also does not escape colons within components.

## Intent approval
Status: DRAFT
