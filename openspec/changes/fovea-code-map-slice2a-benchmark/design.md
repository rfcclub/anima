# Design: Fovea code-map fake-provider benchmark harness (Slice 2A)

## Architecture

1. **Benchmark runner (`src/work/fovea-benchmark.ts`)**:
   - Exports `FoveaBenchmarkTask`, `FoveaBenchmarkSuite`, `FoveaBenchmarkProfile` (`"withoutCodeMap" | "withCodeMap"`), `FoveaBenchmarkRunRecord`, `FoveaBenchmarkPairDelta`, `FoveaBenchmarkReport`, `assertFakeBenchmarkProvider`, `runFoveaBenchmark`, and `formatFoveaBenchmarkReport`.
   - Enforces `assertFakeBenchmarkProvider` on every provider name (`fake-*` only; rejects live provider names such as `claude`, `gemini`, `deepseek`, `qwen`, `openai`, `minimax`, `openrouter`, `neuralwatt`, `supergrok`, `opencode_go`, `xiaomi`).
   - Materializes each task's `seed` files into a temporary bare/local git source repo, creates isolated `WorkStore` (`:memory:`), `SessionStore`, `SessionManager`, and `TokenLedger` / `CostReporter` (`meterProvider`), and runs each task under identical `maxIterations` and `deadlineMs` for both `withoutCodeMap` (omitting `codeMap`) and `withCodeMap` (`codeMap: { enabled: true, binary, ... }`).
   - Supports injecting a fake `fovea` script/binary (or custom `FoveaConfig`) per suite or per task and inspects `code_map` tool responses in provider requests to track `codeMapCalls`, `codeMapOutputChars`, `codeMapBudgetedTokens`, `codeMapTimeoutCount`, and `sawCodeMapError`.
   - Computes paired deltas (`withCodeMap - withoutCodeMap`) for iterations, total tokens, budgeted `code_map` output chars/tokens, and wall time from the exact same task fixtures, and serializes a deterministic structured JSON report (`formatFoveaBenchmarkReport`).

2. **Fixed task-set fixture (`__tests__/work/fixtures/fovea-benchmark.json`)**:
   - Defines deterministic tasks covering `sketch`, `focus`, and `impact` workflows against seeded files (including ignored paths such as `openspec/changes`, `node_modules`, and `.harness`), with scripted fake-provider turns for both `withoutCodeMap` and `withCodeMap` profiles and expected file assertions.

3. **Tests (`__tests__/work/fovea-benchmark.test.ts`)**:
   - Written RED-first for `[BM-1]`..`[BM-5]`, exercising real `createSessionExecutor`, real git, and `SANDBOX_BINARY` (`sandbox-exec`) with fake `fovea` binaries and fake providers only.

## Rollback Plan

Slice 2A adds only `src/work/fovea-benchmark.ts`, `__tests__/work/fovea-benchmark.test.ts`, `__tests__/work/fixtures/fovea-benchmark.json`, and its OpenSpec artifacts. No production runtime path, `package.json`, or lockfile is altered. Roll back cleanly by reverting the commit.
