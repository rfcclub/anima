# Tasks

- [x] Add constrained-schema tests for a duplicate with NULL source, dry run, replay and the sync source index; replay on the base before the fix.
- [x] Cover existing non-NULL destination sources and absent source provenance without overwrites or invented values.
- [x] Cover a source added before the retirement fence, including transactional rollback and committed-write counting.
- [x] Verify the reported count with a strict-schema update trigger, both before and during the retirement fence.
- [x] Preserve eligible source values with a conditional destination update and report actual writes.
- [x] Run focused and related tests, typecheck, build, Orca verify and both gates; report their actual outcomes.
- [x] Reproduce timestamp drift and duplicate source mappings with constrained synthetic databases, including conflicts first seen at retirement.
- [x] Preserve the original timestamp transactionally without disabling unrelated trigger behavior; roll back trigger changes on failure.
- [x] Report provenance conflicts and refuse retirement while any mapping remains unresolved.
- [x] Rerun focused and integration checks, build, and gates on the final diff.
- [x] Cover legacy and versioned Hindsight keys in each conflict path, while retaining generic-source behavior.
- [x] Refuse legacy/versioned aliases assigned to different rows, including late and trigger-created conflicts; accept equivalent aliases already on one row and keep separate banks distinct.
