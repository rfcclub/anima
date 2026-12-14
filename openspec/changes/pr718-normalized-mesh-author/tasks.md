# Tasks

- [x] Add the eligible-worker and claim-worker case regressions in `__tests__/work/open-pr-rearm.test.ts` and record their failures at the reviewed base.
- [x] Normalize only those comparisons in `src/work/reconciler.ts`, and verify an active claim remains a blocker.
- [x] Test the moved-head counter for both `in-review` and `revising` through the reconciler.
- [x] Run the focused and related work and Mesh tests, build steps, and typecheck; record excluded VM and sandbox tests.
- [ ] Record verify, gate-plan and gate-code verdicts without relabeling them.
