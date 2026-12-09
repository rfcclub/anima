# Plan: harness evolution, versioned modular candidates and offline gated evaluation

- [x] Reconcile overlapping work: no existing harness-evolution module; #738 (quarantine/recovery), #740 (provider
      profiles) and #73 (`scripts/harness-qualification.ts`) are the boundaries the candidate scope must not cross.
- [x] Add RED tests in `__tests__/harness-evolution/evaluate.test.ts` and `__tests__/harness-evolution/runner.test.ts`
      covering the manifest pins, the offline comparison and every negative gate.
- [x] Record the RED: with baseline behaviour substituted for the candidate, the two acceptance tests fail.
- [x] Implement `src/harness-evolution/`: `manifest.ts`, `fixtures.ts`, `simulate.ts`, `evaluate.ts`, `bundle.ts`
      and the first candidate `candidates/pre-stop-verify.ts`.
- [x] Add the operator-facing runner `scripts/harness-evolution.ts` and the candidate directory
      `harness-candidates/pre-stop-verify/manifest.json`.
- [x] Run the focused tests, the full suite and the publish guard.

## Acceptance criteria mapping
- AC-1 (four concerns mapped; narrow per-run hook adapter; no blanket rewrite): `src/harness-evolution/simulate.ts`
  `HarnessHooks` over the existing loop contract; `src/harness-evolution/manifest.ts` `CONCERNS`.
- AC-2 (versioned manifest pins module digest, baseline, model profile, scope, budget, suite version):
  `__tests__/harness-evolution/evaluate.test.ts` -> `candidate manifest > pins the module digest, baseline, model profile, change scope, budget and suite version`
- AC-3 (baseline vs candidate on development/held-out with success, tokens, tools, latency, failure, search cost):
  `__tests__/harness-evolution/evaluate.test.ts` -> `offline evaluation > compares baseline and candidate on development and held-out fixtures with the required metrics`
- AC-4 (negative tests: policy bypass, evaluator mutation, stale results, skipped verification, repeated side effects):
  `__tests__/harness-evolution/evaluate.test.ts` -> the `negative tests` block.
- AC-5 (disposable workspace, no provider/secret/network, independent evaluator outside candidate write scope):
  `__tests__/harness-evolution/evaluate.test.ts` -> `negative tests > evaluator mutation: a candidate that rewrites its own judge is refused`
- AC-6 (export an evidence bundle, no auto-deploy):
  `__tests__/harness-evolution/runner.test.ts` -> `offline runner > evaluates a candidate directory, exports a bundle, and never deploys`
- AC-7 (first candidate is a bounded loop-breaker plus pre-stop verification hook):
  `__tests__/harness-evolution/evaluate.test.ts` -> `offline evaluation > compares baseline and candidate on development and held-out fixtures with the required metrics`
