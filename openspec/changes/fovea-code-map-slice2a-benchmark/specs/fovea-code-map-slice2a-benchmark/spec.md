## ADDED Requirements

### Requirement: Fake-provider paired benchmark harness for code_map
The benchmark harness (`runFoveaBenchmark`) SHALL execute a fixed task set under identical `maxIterations` and `deadlineMs` limits for both `withoutCodeMap` and `withCodeMap` profiles using fake providers and fake `fovea` binaries/configs only, refusing any live provider name before execution, measuring iterations, tokens (including budgeted `code_map` output characters and token budget), wall time, and pass/fail per task, computing paired deltas (`withCodeMap - withoutCodeMap`), and emitting a structured JSON report.

#### Scenario: BM-5 Paired deltas and structured JSON report
- **WHEN** `runFoveaBenchmark` runs the fixed task set without vs with `code_map` using fake providers
- **THEN** it records pass/fail, tokens, and wall time, computes paired deltas, emits a JSON report, and rejects live providers

### Requirement: Benchmark enforcement of ignore profile, token budget, sandbox tmp, and timeouts
Benchmarked `withCodeMap` runs via `runFoveaBenchmark` and `runFovea` SHALL preserve the Slice 1 sandbox and bounding guarantees so benchmark measurements reflect bounded execution and surface timeouts explicitly.

#### Scenario: BM-1 Ignore-profile view respected
- **WHEN** a benchmarked task runs `code_map` with `useDefaultIgnoreProfile: true` and custom `ignorePaths`
- **THEN** the `code_map` view omits default and custom `ignorePaths` while keeping tracked source files

#### Scenario: BM-2 Token budget enforced
- **WHEN** `code_map` receives an out-of-range `tokens` budget or output exceeding the capture cap
- **THEN** it enforces token budget bounds and output capture cap while recording budgeted tokens

#### Scenario: BM-3 Sandbox temp path confined
- **WHEN** a fake `fovea` binary executes inside a benchmarked `code_map` run
- **THEN** it confines `TMPDIR` to work `tmp`, denies tree writes, and cleans the mirror view

#### Scenario: BM-4 Timeout reported not hung
- **WHEN** a stalling fake `fovea` binary exceeds `timeoutMs`
- **THEN** it stops and reports the stalling fake fovea timeout cleanly without hanging
