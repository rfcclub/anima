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
   the production harness `src/agents/` — `runLoopMode` and its session/turn runner, which a candidate adds hooks
   beside rather than rewriting — the lane's approval/store/recovery/quarantine boundaries, provider profiles,
   `scripts/harness-qualification.ts`) or `EVALUATOR_PATHS`. That manifest gate runs before the trusted-registry
   check and the import, so a protected module path never reaches either. `moduleDigest` is `sha256:` over the exact source bytes; `canonicalJson` (sorted keys) makes
   two equal values byte-identical evidence, and `manifestDigest` is taken over it. `TRUSTED_REGISTRY` names the
   reviewed candidate directories, and `insideTrustedRegistry` decides whether a module may be loaded at all.
2. **`fixtures.ts`** — a versioned, parsed-and-checked fake-provider suite split into `development` and `heldOut`.
   `SUITE_VERSION` is the version a manifest pins; a suite of another version makes every earlier result unrelated.
3. **`simulate.ts`** — `driveFixture` runs a fixture against one hook set and one budget and reports turns, tokens,
   latency, tool calls, `repeatedSideEffects`, `refusedRepeats`, `unverifiedAccepts`, `hookFailures`, stop reason and
   `verifiedStop`. The context handed to a hook is deep-frozen and carries copies, never the driver's live record. A
   throwing or malformed hook is counted as `hookFailures` and ends the run as `hook_failure` with a failure
   reason — never as permissive advice: a crash in `beforeStop` is not `accept`, and a crash in `beforeTurn` is not
   `allow`. The advised action must also be one that hook may give (`accept`/`reject` for a stop, `allow`/
   `refuse-repeat` for a turn): `{action: "allow"}` from `beforeStop` is a hook failure, not an implicit accept that
   would skip the pre-stop verification gate. The `done` signal is parsed attribute-aware, so a reason containing `>`
   (`reason="a > b"`) still stops the run.
4. **`baseline.ts`** — the trusted baseline artifact: the replay driver's source plus the suite's canonical bytes.
   `baselineArtifactSource`/`baselineArtifactDigest` are what a manifest's `baseline.digest` pins, so the baseline is
   identified by the logic it runs, not by a version label or a comment string.
5. **`evaluate.ts`** — `evaluateCandidate` is a pure function of (manifest, module source, changed paths, suite, hook
   factory, baseline artifact, evaluator digest). It refuses on digest/version/scope/staleness first, refuses
   `fixture_budget` when the whole baseline-plus-candidate comparison does not fit `maxFixtureRuns` (nothing runs),
   then compares both splits, then gates: `hook_failure`, `repeated_side_effect` (candidate side, absolute),
   `unverified_stop` (compared to baseline), `regression` — paired by fixture id, so one fixture passing does not pay
   for another failing — and `no_measurable_benefit` when the predeclared `expectedBenefit.heldOutSuccessGain` is not
   met. Hooks are resolved through a factory once per fixture run so per-run hook state cannot leak between
   fixtures; the factory is candidate code too, so a factory that throws (or returns something that is not a hook
   set) is recorded as that fixture's `hook_failure` rather than rejecting the evaluation.
   `isSameEvidence` compares the module, baseline, canonical suite and evaluator digests, not the version string.
6. **`bundle.ts`** — canonical JSON (sorted keys) evidence export. `autoDeploy` is typed `false`; a bundle claiming
   otherwise, or a relative directory, is refused.
7. **`candidates/pre-stop-verify.ts`** — the first candidate: a stateless `beforeStop` that rejects a `<DONE>` whose run
   has not verified (the driver honours at most one rejection, so it is bounded by construction) and a stateless
   `beforeTurn` that refuses a repeat of an identical side-effecting call.
8. **`scripts/harness-evolution.ts`** — the operator entry point. Its order is the gate: (1) parse and validate
   `harness-candidates/<id>/manifest.json`; (2) bind the exact artifact — the module must lie inside `TRUSTED_REGISTRY`,
   exist, resolve (via `realpath`) to a path that is still inside `TRUSTED_REGISTRY` (a symlink out of the registry is
   refused, since the digest read and `import()` would follow it), and digest-match the manifest; (3) derive the
   changed set from the pinned revisions with
   `changedPathsFromGit` (`merge-base` plus `git diff --name-only --no-renames`), returning inconclusive when the diff
   cannot be resolved or is empty; (4) only then import the module's `createHooks`. It evaluates, prints the
   comparison, optionally writes the bundle, and exits 0 accepted / 1 refused / 2 could not run.

## Isolation and boundaries

- No provider, network, GitHub, secret or production state is touched: the suite is static bytes and the hooks are pure
  functions of a frozen context.
- Candidate code runs in the evaluator's own process. A frozen hook context is not execution isolation, so the PoC
  restricts acceptance to the reviewed, committed registry: the manifest is validated and the artifact bound by digest
  *before* the import, the module path is resolved with `realpath` so a symlink planted inside the registry cannot
  point out of it, and any module outside the registry is refused (exit 2) with its initialization never run.
  Where a separately enforced sandbox is unavailable, acceptance is unavailable with it — the boundary is stated, not
  simulated.
- The changed set comes from git against the pinned base, never from the caller: the gate attests the diff it derived,
  and an unverifiable or empty diff is inconclusive rather than clean. A caller-supplied revision is validated as a
  revision and passed after `--end-of-options`, so it can never be parsed by git as an option (`--output=`,
  `--upload-pack=`).
- The evaluator lives outside the candidate's write scope; a changed path under `src/harness-evolution/` (including
  `bundle.ts`) or `scripts/harness-evolution.ts` is `evaluator_mutation`, and a changed path under `PROTECTED_PATHS` is
  `scope_violation`.
- Room identity and work authorization are untouched: #738 (recovery/quarantine boundaries) and #740 (provider profiles)
  appear only as protected path prefixes, and the #73 harness-qualification judge is protected the same way.
- The production harness is not a candidate surface: `src/agents/` is protected, so a manifest whose module path or
  allowed change scope reaches `runLoopMode` (or any file besides it) is refused by the manifest gate before the
  trusted-registry check, the digest read or the import. A no-op candidate is refused with `repeated_side_effect` and
  `no_measurable_benefit`: the comparison counts repeats absolutely on the candidate side, so the baseline's own
  repeated write is named rather than excused as "no change, therefore a pass".
- No auto-deploy: the only output is a bundle, and the CLI's exit code is a gate result, not a deployment.

## Rollback plan

The change is additive and imports nothing from the existing runtime, so reverting it is deleting
`src/harness-evolution/`, `harness-candidates/`, `scripts/harness-evolution.ts`,
`__tests__/harness-evolution/` and this change. No schema, configuration key or default behaviour changes; no existing
module is modified.
