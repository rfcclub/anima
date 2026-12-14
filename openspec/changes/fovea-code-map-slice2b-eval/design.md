# Design: run the fixed code-map corpus and report what it cost

## Components

1. **CLI script (`scripts/evaluate-code-map.ts`)**:
   - Thin, runnable entry point over `src/work/fovea-benchmark.ts`. Default corpus is `__tests__/work/fixtures/fovea-benchmark.json`.
   - Parses flags (`--json`, `--fovea <absolute path>`, `--suite <file>`), loads the suite, runs `runFoveaBenchmark`, formats the result.
   - Live providers are refused before any session runs (the same `assertFakeBenchmarkProvider` guard the harness uses).
   - A `--json` flag emits the structured JSON report (`formatFoveaBenchmarkReport`); otherwise a plain text table is printed.
   - Exit codes: `0` the corpus was measured and at least one run passed, `1` the corpus was measured but no run passed in either arm (an unavailable sandbox or a broken `fovea` binary fails everything, so an exit-code-only caller must not see success), `2` the evaluation itself could not be performed (live provider, unreadable suite, missing binary, harness failure); `1` and `2` are never read as a pass.

2. **Test (`__tests__/work/code-map-eval.test.ts`)**:
   - Covers CLI parsing (valid flags, unknown flags, missing values, absolute-binary enforcement), live-provider refusal, unreadable suite handling, harness failure handling, text/JSON formatting, and the CLI's `--json` passthrough.
   - The only real paired run is gated on a working sandbox probe (`SANDBOX_BINARY` + `probeSandbox()`); when unavailable it is skipped with a clear reason (`isolation unavailable: ...`).

## CLI Usage

```sh
bun scripts/evaluate-code-map.ts
bun scripts/evaluate-code-map.ts --json
bun scripts/evaluate-code-map.ts --fovea /opt/bin/fovea --suite path/to/corpus.json
```

## Non-goals

- Live model runs. Live runs need separate approval of the task set, model pair and budget.
- A persistent index service.

## Rollback Plan

Slice 2B adds only `scripts/evaluate-code-map.ts`, `__tests__/work/code-map-eval.test.ts` and its OpenSpec artifacts. No production runtime path, `package.json`, or lockfile is altered. Roll back cleanly by reverting the commit.
