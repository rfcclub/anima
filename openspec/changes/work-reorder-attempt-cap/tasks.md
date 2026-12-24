# Implementation Plan

### Task 1: Cap failed chains (SC-1, SC-2, SC-3)
- [x] RED: add `__tests__/work/reorder-cap.test.ts`; six of its tests fail against the base scanner and adapter.
- [x] GREEN: add `src/work/reorder-count.ts` and `src/work/reorder-cap.ts`, hold capped issues in `src/work/order-scanner.ts`, pass comment authors from `src/work/gh-adapter.ts` and agent logins from `src/mesh-jobs/start.ts`.
- [x] Prove the counting rule with gdp-wired and refuse the broken variant in `test/fixtures/gdp/reorder-cap-broken.ts`.
