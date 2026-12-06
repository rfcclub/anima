# Implementation Plan: pr647-revise-ack-identity

## Task 1: Add regression coverage

- [x] Add an isolated same-head replacement test proving that a returned job for an older pull request cannot be recorded for the replacement (SC-1).
- [x] Add a temporary read failure and recovery test proving the job ID remains pinned and a second job is not submitted (SC-2, SC-3).
- [x] Add an inconsistent work reference test that remains pending (SC-4).
- [x] Run the focused tests against the unchanged code and capture their failing assertions.
- [x] Reproduce replacement of the outbox operation during the new remote lookup before adding the transactional fence (SC-5).

## Task 2: Verify returned jobs

- [x] In `src/work/reconciler.ts`, validate the job read by the pinned producer after persisting a newly returned ID; share the existing validation with the previously pinned path.
- [x] In `src/work/store.ts`, recheck the work and pinned outbox operation inside an immediate transaction before recording the event and completing the operation (SC-5).
- [x] Re-run the focused tests, selected work and mesh-jobs suites, and typecheck. Record any baseline-only failure separately.
- [x] Run build and Orca verification and gates, preserving their actual results and executable test output; retain the gate-plan refusal and degraded gate-code run as reported.
