# Proposal: Fovea code-map fake-provider benchmark harness (Slice 2A)

Source issue: `rfcclub/anima#278` (Slice 2A). Slice 2A adds an offline, reproducible benchmark harness (`src/work/fovea-benchmark.ts`) and fixed task-set fixture (`__tests__/work/fixtures/fovea-benchmark.json`) that execute paired `withoutCodeMap` vs. `withCodeMap` sessions through `createSessionExecutor` using fake providers and fake `fovea` binaries only, computing per-task pass/fail, iterations, tokens (including budgeted `code_map` output chars/tokens), wall time, paired deltas, and a structured JSON report.
