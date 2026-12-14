# Plan: the orchestrator writes a work order

- [x] Add RED tests in `__tests__/work/order-create-cli.test.ts` for CR-1..CR-8 and record the RED run (7 of 8 failing).
- [x] Export the shared validator from `src/work/order-queue.ts` as `normalizeEnqueueInput`.
- [x] Add the `create` subcommand, its flags and `parseCreate` in `src/work/order-cli.ts`.
- [x] Add the execution branch that calls `queue.enqueue` and prints `created`/`exists`.
- [x] List `create` and `stats` in the `src/cli.ts` help line.
- [x] Run the new suite plus `order-queue`, `order-lanes`, `order-scanner`, `order-runner`, `order-production`,
      `order-migration`, `order-workspace` and `order-concurrency`.
