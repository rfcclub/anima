# Design: harness evolution, versioned modular candidates and offline gated evaluation

## Overview

Follow trace attribution rather than a rewrite. `src/harness-evolution/` is one new, self-contained module group:
nothing existing is modified, and each piece maps onto a concern the runtime already has.

| concern | existing runtime | this PoC |
| --- | --- | --- |
| context/state | `SessionStore` / `SessionManager` turns, `RunCheckpoint` | `Fixture.turns`, replay `TurnContext` |
| control | `runLoopMode` iteration bound, `parseLoopSignal`, `LoopSignal` | `driveFixture` loop, budget, `StopAdvice` |
| action interface | `LoopHostTools` / `LoopHost.beginStep`/`endStep` | `ReplayToolCall`, `ExecutedCall` |
| verification/recovery | unverified `<DONE>`, `verification_skipped`, recovery markers | `beforeStop` pre-stop gate, `refusedRepeats`, `hookFailures` |

The candidate is the narrow adapter: `HarnessHooks` (`beforeTurn`, `beforeStop`) is the whole surface, and an absent hook
is exactly the baseline. `driveFixture` is the driver and the only thing that ends a run.

## Components

1. **`manifest.ts`** — `parseCandidateManifest` validates an untrusted manifest field by field, fails closed with the field
   name, and refuses any scope or module path that collides with `PROTECTED_PATHS` (room identity, work authorization,
   the lane's approval/store/recovery/quarantine boundaries, provider profiles, `scripts/harness-qualification.ts`) or
   `EVALUATOR_PATHS`. `moduleDigest` is `sha256:` over the exact source bytes.
2. **`fixtures.ts`** — a versioned, parsed-and-checked fake-provider suite split into `development` and `heldOut`.
   `SUITE_VERSION` is the version a manifest pins; a suite of another version makes every earlier result unrelated.
3. **`simulate.ts`** — `driveFixture` runs a fixture against one hook set and one budget and reports turns, tokens,
   latency, tool calls, `repeatedSideEffects`, `refusedRepeats`, `unverifiedAccepts`, `hookFailures`, stop reason and
   `verifiedStop`. The context handed to a hook is deep-frozen and carries copies, never the driver's live record. A
   throwing or malformed hook is counted as `hookFailures` and falls back to baseline advice.
4. **`evaluate.ts`** — `evaluateCandidate` is a pure function of (manifest, module source, changed paths, suite, hook
   factory, baseline source). It refuses on digest/version/scope/staleness first, then compares both splits, then gates:
   `hook_failure`, `repeated_side_effect` (candidate side, absolute), `unverified_stop` (compared to baseline),
   `regression` (held-out and development). Hooks are resolved through a factory once per fixture run so per-run hook
   state cannot leak between fixtures. `isSameEvidence` compares the pinned digests.
5. **`bundle.ts`** — canonical JSON (sorted keys) evidence export. `autoDeploy` is typed `false`; a bundle claiming
   otherwise, or a relative directory, is refused.
6. **`candidates/pre-stop-verify.ts`** — the first candidate: a stateless `beforeStop` that rejects a `<DONE>` whose run
   has not verified (the driver honours at most one rejection, so it is bounded by construction) and a stateless
   `beforeTurn` that refuses a repeat of an identical side-effecting call.
7. **`scripts/harness-evolution.ts`** — the operator entry point. It loads `harness-candidates/<id>/manifest.json`, imports
   the module's `createHooks`, evaluates, prints the comparison, optionally writes the bundle, and exits 0 accepted /
   1 refused / 2 could not run.

## Isolation and boundaries

- No provider, network, GitHub, secret or production state is touched: the suite is static bytes and the hooks are pure
  functions of a frozen context.
- The evaluator lives outside the candidate's write scope; a changed path under `src/harness-evolution/` is
  `evaluator_mutation`, and a changed path under `PROTECTED_PATHS` is `scope_violation`.
- Room identity and work authorization are untouched: #738 (recovery/quarantine boundaries) and #740 (provider profiles)
  appear only as protected path prefixes, and the #73 harness-qualification judge is protected the same way.
- No auto-deploy: the only output is a bundle, and the CLI's exit code is a gate result, not a deployment.

## Rollback plan

The change is additive and imports nothing from the existing runtime, so reverting it is deleting
`src/harness-evolution/`, `harness-candidates/`, `scripts/harness-evolution.ts`,
`__tests__/harness-evolution/` and this change. No schema, configuration key or default behaviour changes; no existing
module is modified.
