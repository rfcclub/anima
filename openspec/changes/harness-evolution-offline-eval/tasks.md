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
- [x] Revision after review: the runner validates the manifest, binds the artifact (trusted registry, existence,
      byte digest) and derives the changed set from git *before* importing the candidate module; `fixture_budget` is
      enforced before dispatch; the bundle pins the canonical suite digest and the evaluator artifact digest;
      acceptance requires a predeclared `expectedBenefit` and paired non-regression by fixture id.
- [x] Fourth review revision: a hook must advise an action it may give — `{action: "allow"}` from `beforeStop` is a
      `hook_failure`, never an implicit accept that skips the pre-stop verification gate (including after a prior
      rejection); the candidate's `createHooks` factory is candidate code too, so a factory that throws or returns
      something that is not a hook set is recorded as that fixture's `hook_failure` instead of rejecting the
      evaluation; the runner resolves the caller-supplied repository root inside the same guard as the module, so an
      unreadable root is exit 2 (`inconclusive`) rather than an uncaught exception; `canonicalJson`'s recursion is
      pinned by a test that would catch comparing the outer parameter instead of the visited value.
- [x] Third review revision: `src/agents/` (the production harness owning `runLoopMode`) is now a protected path, so a
      manifest whose module path or change scope names the production loop — including the single file
      `src/agents/loop.ts`, which the earlier `loader.ts`-only rule let through — is refused by the manifest gate
      before the trusted-registry check or the import. A runner test pins the no-op refusal reasons
      (`repeated_side_effect`, `no_measurable_benefit`) at the entry point.
- [x] Second review revision: the registry check resolves symlinks (`realpath`) before the digest read and the
      import, so a link inside the registry cannot load unreviewed code; caller-supplied revisions are pattern-checked
      and passed after `--end-of-options`, so a value like `--output=<file>` is never parsed as an argument; the
      evaluator's own artifacts are digested before the candidate module is imported; a throwing or malformed hook
      fails the run closed as `hook_failure` instead of falling back to `allow`/`accept`; and the `<DONE>` signal is
      parsed attribute-aware, so `reason="a > b"` still stops the run.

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
  `__tests__/harness-evolution/runner.test.ts` -> `offline runner > evaluates the checked-in candidate and reports the comparison without deploying`
- AC-7 (first candidate is a bounded loop-breaker plus pre-stop verification hook):
  `__tests__/harness-evolution/evaluate.test.ts` -> `offline evaluation > compares baseline and candidate on development and held-out fixtures with the required metrics`
- AC-8 (artifact bound before load; the changed set is derived, not supplied):
  `__tests__/harness-evolution/runner.test.ts` -> `offline runner > a candidate module outside the reviewed registry is refused before it is imported` and `offline runner > an unverifiable diff is inconclusive (exit 2), never read as clean`
- AC-9 (fixture-run ceiling enforced before dispatch):
  `__tests__/harness-evolution/evaluate.test.ts` -> `negative tests > fixture budget: a comparison that cannot fit is refused before any fixture runs`
- AC-10 (paired non-regression and a predeclared benefit, so a no-op is not an acceptance):
  `__tests__/harness-evolution/evaluate.test.ts` -> `negative tests > paired non-regression: a fix on one fixture does not pay for a break on another` and `negative tests > no-op: an identical candidate does not satisfy a declared benefit`
- AC-11 (evidence freshness is bound to artifacts, not version strings):
  `__tests__/harness-evolution/evaluate.test.ts` -> `negative tests > stale results: a changed fixture body under the same version is not the same evidence`
