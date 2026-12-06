# Implementation Plan: pr718-revise-checkpoint-routing

## Tasks

### Task 1: Separate revise and start-work limit handling

**Files:**
- Modify: `src/work/consumer.ts`
- Test: `__tests__/work/consumer.test.ts`

- [x] Add deadline and iteration-limit revise regressions with checkpointing configured; run them before the implementation and retain the expected failures.
- [x] Restrict start-work checkpoint selection to start-work jobs.
- [x] Run the new regressions and relevant existing work-consumer tests.

## Verification

- [ ] Run typecheck and an appropriate build.
- [ ] Run Orca verify, gate-plan and gate-code; report each result as returned.
- [ ] Update the code graph.
