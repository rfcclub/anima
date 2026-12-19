# Design: the orchestrator writes a work order

## Architecture

`runWorkOrdersCommand` gains a `create` branch that calls `queue.enqueue`, the one idempotent write the scan,
migration and handoff already use. There is no second write path, so a create can never produce a row the scan could
also produce twice.

## Components

- `src/work/order-queue.ts`: `normalizeOrderInput` becomes the exported `normalizeEnqueueInput`, so parsing and
  enqueueing validate at the same boundary. `enqueue` calls it exactly as before.
- `src/work/order-cli.ts`: a `create` variant of `WorkOrdersCommand`, `--kind`, `--issue`, `--round`, `--priority`
  flags, `--assignee` as an alias of `--agent`, and `parseCreate`, which runs `normalizeEnqueueInput` before returning
  so a malformed order is refused at parse time. `create` prints `created <order>` or `exists <order>`, or the whole
  `EnqueueWorkOrderResult` with `--json`.
- `src/cli.ts`: the help line lists `create` and `stats`.

## Data Model

No change. A created order is an ordinary open row; its unique key comes from the same `orderUniqueKey`.

## Test Strategy

| Scenario ID | Test File | Type |
|-------------|-----------|------|
| CR-1, CR-2 | __tests__/work/order-create-cli.test.ts | unit (parser) |
| CR-3, CR-4, CR-5, CR-6 | __tests__/work/order-create-cli.test.ts | unit (real sqlite in a temp dir) |
| CR-7 | __tests__/work/order-create-cli.test.ts | integration (runner with a failing source) |
| CR-8 | __tests__/work/order-create-cli.test.ts | unit (usage text) |

## Dependencies

None.

## Migration

None. No table, column or existing command changes.
