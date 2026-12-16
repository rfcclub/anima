# Design: Two-lane order queue, slice 1

## Architecture

The lane is a pure function of the order kind, not a new column: no schema change, no migration, and orders created before the change are already in the right lane. The queue exposes the lane model (`WorkOrderLane`, `laneOfKind`, `kindsOfLane`) and every pull path takes a lane. Omitting the lane means `work`, which is fail-closed for the work worker (it cannot receive a review order) and backwards compatible (no review order exists today).

## Components

- `src/work/order-queue.ts`: add `WorkOrderLane = "work" | "review"`, `LANE_KINDS`, `laneOfKind`, `kindsOfLane`, `assertLane`; `pullAndClaim(agent, lane = "work")` filters `kind IN (...)`; `claim(orderId, agent, lane?)` returns `wrong-lane` before touching the row; `ListWorkOrdersFilter.lane`; `WorkOrderStats.lanes`.
- `src/work/order-runner.ts`: `RunNextWorkOrderDeps.lane?` passed to `pullAndClaim`.
- `src/work/order-cli.ts`: `--lane` for `pull`, `claim`, `list`; `stats` prints a line per lane.
- `src/work/production.ts` and `order-scanner.ts` need no change: they use the default work lane. The review lane worker and the scanner that creates review orders are later slices of #935.

## Data Model

No table change. `WorkOrderStats` gains `lanes: Record<WorkOrderLane, { total, counts, oldestActiveAt }>`; the existing fields keep their meaning. `ClaimWorkOrderResult` gains the reason `wrong-lane`.

## Test Strategy

| Scenario ID | Test File | Type |
|-------------|-----------|------|
| LN-1, LN-2 | __tests__/work/order-lanes.test.ts | unit |
| LN-3, LN-4, LN-5 | __tests__/work/order-lanes.test.ts | unit (real sqlite in a temp dir, fake clock) |
| LN-6, LN-7 | __tests__/work/order-lanes.test.ts | unit |
| LN-8 | __tests__/work/order-lanes.test.ts | integration (runner with fake session, CLI parse and run) |

## Dependencies

None.

## Migration

None. Existing orders keep their kinds; a caller that never passes a lane keeps working and now cannot be handed a review order.
