# Tasks

- [x] Add replacement-entry and state-cycle regressions in `__tests__/work/reconciler.test.ts` and record their failures at the reviewed base.
- [x] Fence `recordRereviewJob`, the assignment event, and `completeOutbox` in `src/work/store.ts`; use the fence from the review branch of `src/work/reconciler.ts`.
- [x] Add a changed-payload regression against the initial fence, then compare the full expected payload.
- [x] Extend the retry test in `__tests__/work/review-assignees.test.ts` to check the saved skipped list.
- [x] Run the focused and related work and Mesh tests, build steps, and typecheck; record excluded VM and sandbox tests.
- [ ] Record verify, gate-plan and gate-code verdicts without relabeling them.
