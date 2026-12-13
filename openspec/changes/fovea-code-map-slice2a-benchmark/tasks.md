# Plan: fovea code-map fake-provider benchmark harness (Slice 2A)

- [x] Author Standard Orca spec and pass `orca gate-plan fovea-code-map-slice2a-benchmark`.
- [x] Add RED tests in `__tests__/work/fovea-benchmark.test.ts` and fixture `__tests__/work/fixtures/fovea-benchmark.json` covering SC-1..SC-5 (`BM-1`..`BM-5`), and run `orca record-red`.
- [x] Implement `src/work/fovea-benchmark.ts` with fake-provider guardrail, paired `withoutCodeMap` vs `withCodeMap` execution, delta computation, and structured JSON report formatting.
- [x] Run focused tests (`fovea-benchmark.test.ts`, `fovea.test.ts`, `executor.test.ts`, `no-live-calls.test.ts`), `bun run typecheck`, `orca verify --coverage-only`, `orca gate-code`, and `bun scripts/publish-guard.ts`.

## Acceptance criteria mapping
- SC-1 (`[BM-1]` ignore-profile view respected): `__tests__/work/fovea-benchmark.test.ts` -> `[BM-1] respects default and custom ignorePaths in benchmarked code_map view`
- SC-2 (`[BM-2]` token budget enforced): `__tests__/work/fovea-benchmark.test.ts` -> `[BM-2] enforces token budget bounds and output capture cap while recording budgeted tokens`
- SC-3 (`[BM-3]` sandbox temp path confined): `__tests__/work/fovea-benchmark.test.ts` -> `[BM-3] confines TMPDIR to work tmp, denies tree writes, and cleans mirror view`
- SC-4 (`[BM-4]` timeout reported, not hung): `__tests__/work/fovea-benchmark.test.ts` -> `[BM-4] reports stalling fake fovea timeout cleanly without hanging`
- SC-5 (`[BM-5]` with/without-map paired deltas & JSON report): `__tests__/work/fovea-benchmark.test.ts` -> `[BM-5] runs fixed task set without vs with code_map, computes paired deltas, emits JSON report, and rejects live providers`
