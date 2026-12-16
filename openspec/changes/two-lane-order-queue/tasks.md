# Plan: two-lane order queue, slice 1

- [x] Add RED tests in `__tests__/work/order-lanes.test.ts` for LN-1..LN-8 and record the RED run.
- [x] Implement the lane model and lane-aware pull/claim/list/stats in `src/work/order-queue.ts`.
- [x] Thread the lane through `runNextWorkOrder` and the `anima work orders` CLI.
- [x] Run the new suite plus `order-queue`, `order-runner`, `order-scanner`, `order-production` and `order-migration` tests, then `bun run typecheck`.
- [x] Open a draft PR with the bot assignee and auto-merge armed; later slices stay on #935.

## Acceptance criteria mapping
- LN-1, LN-2: lane model; LN-3, LN-4, LN-5: pull; LN-6: claim fence; LN-7: list and stats; LN-8: runner and CLI.