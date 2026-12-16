# Proposal: run the fixed code-map corpus and report what it cost

Source issue: `rfcclub/anima#278` (Slice 2B). Add a runnable evaluation entry point (`scripts/evaluate-code-map.ts`) and a small test surface (`__tests__/work/code-map-eval.test.ts`) that reports the paired `withoutCodeMap` / `withCodeMap` measurements for the existing fixed fixture (`__tests__/work/fixtures/fovea-benchmark.json`). The script is offline-only (fake providers, fake `fovea` binaries); a live run needs separate approval.
