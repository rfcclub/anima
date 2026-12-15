# Intent: fovea-code-map-slice2a-benchmark

Source issue: `rfcclub/anima#278` (Slice 2A; approved intent, label `orca:approved`, assigned `assigned:aura` / `claimed:aura`).

## Problem

Slice 1a (`#788`) and Slice 1b (`#909`) added the sandboxed `fovea` CLI runner (`src/work/fovea.ts`), opt-in `code_map` tool wiring, ignore-profile views, and reviewer impact injection. Before deciding on supply-chain provisioning of `@monotykamary/fovea`, the work lane needs an offline, reproducible benchmark harness that measures with-vs-without `code_map` runs over a fixed task set using fake providers and fake `fovea` binaries only, and tests the runtime guarantees (`ignorePaths`, token budget, sandbox `TMPDIR`, timeout reporting) inside benchmarked sessions.

## Desired Outcome

Deliver Slice 2A: a deterministic offline benchmark harness (`src/work/fovea-benchmark.ts`) and fixed task-set fixture (`__tests__/work/fixtures/fovea-benchmark.json`) that execute each task both without `code_map` and with `code_map` (fake `runFovea` binary / stub `FoveaConfig` injection, fake providers only) under identical limits, measure iterations, tokens (including budgeted `code_map` output chars/tokens), wall time, and pass/fail per task, compute paired deltas, and emit a structured JSON report.

## Non-Goals

- Provisioning or downloading `@monotykamary/fovea` or `@ast-grep/cli`, or modifying `package.json` / lockfiles (still gated on owner supply-chain approval).
- Live-model or live-binary benchmark runs or live spend.
- Touching `src/work/reconciler.ts` (`#762` / PR `#647`) or the skills catalog (`#274` / PR `#677`).

## Constraints

- Fake providers only (`assertFakeProviderOnly` rejects any real provider name before calling `createSessionExecutor`).
- Reproducible offline execution with real git, real `SANDBOX_BINARY` (`sandbox-exec`), real `TokenLedger` / `CostReporter`, and fake `fovea` executables or stubbed `FoveaConfig` injection.
- Fixed task-set comparison uses identical `maxIterations` and `deadlineMs` across `withoutCodeMap` and `withCodeMap` profiles.

## Success Criteria

- `[BM-1]` Ignore-profile view respected: benchmarked `sketch`/`focus` runs exclude `openspec/changes`, `node_modules`, `.harness`, and configured `ignorePaths` from the view passed to `fovea` while preserving tracked source files.
- `[BM-2]` Token budget enforced: out-of-range `tokens` fail closed without spawning, and valid budgets cap captured output chars (`min(maxOutputChars, tokens * 6)`) while recording budgeted output chars/tokens in the benchmark report.
- `[BM-3]` Sandbox temp path confined: inside benchmarked `code_map` execution, `TMPDIR` stays inside the work `tmp` directory, writes outside `tmp` are denied, and `fovea-view-*` temp views are cleaned up.
- `[BM-4]` Timeout reported: a stalling fake `fovea` binary exceeding `timeoutMs` is stopped promptly, returns an explicit timeout-and-stopped error without hanging, and records the timeout/failure in the structured report.
- `[BM-5]` Paired deltas and structured JSON report: running the fixed task set without vs. with `code_map` under identical limits computes per-task pass/fail, iterations, tokens, budgeted map output, wall time, and paired deltas into deterministic JSON, and refuses any live provider.

## Intent Approval

Status: APPROVED
Approved by: owner (`rfcclub/anima#278`, label `orca:approved`; Slice 2A assigned by Coda)
Date: 2026-12-12
