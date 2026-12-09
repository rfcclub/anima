# Intent: harness-evolution-offline-eval

Source issue: `rfcclub/anima#774` (approved intent).

## Problem

The runtime has never had a way to try a change to the harness itself — the loop, its stop conditions,
its tool boundary — and compare it against the current behaviour with evidence. Without that, every
harness change is either argued from theory or shipped blind.

## Desired Outcome

A small executable PoC that attributes the existing Bun runtime to four concerns (context/state, control,
action interface, verification/recovery), and compares one versioned candidate against the baseline
offline, over development and held-out fixtures, with a gate that refuses every shortcut.

- A candidate manifest pins the module digest, the baseline, the model profile, the allowed change scope,
  the budget and the test-suite version, and fails closed naming the offending field.
- The first candidate is a bounded pre-stop verification hook plus a repeat-side-effect loop-breaker, over
  the existing loop contract — narrow hooks, no rewrite.
- The evaluator is independent of the candidate: the candidate supplies hooks only, its frozen context is
  the driver's copy, and it may neither change nor shadow the evaluator's own files.
- Evaluation runs in memory over fake-provider replays: no provider, no network, no production state and no
  real secret by default.
- The comparison reports success, token and tool counts, latency, failure rates and search cost.
- The output is an evidence bundle, exported to a directory the operator names. There is no deploy step.

## Non-Goals

- Changing the production `runLoopMode` call path or enabling any candidate by default.
- Provisioning, downloading or pinning new dependencies.
- Real provider evaluation, live fixtures, or recording a held-out set from production traffic.
- Any automatic deployment, auto-merge or lane change.

## Constraints

- Preserve existing room identity and work authorization: no file under `src/identity/`,
  `src/identity-runtime/`, `src/agents/loader.ts`, the lane (`src/work/`, `src/mesh-jobs/`) or the harness
  qualification judge may be in a candidate's change scope. This respects #738/#740 boundaries and the
  existing #73 harness contracts.
- Never widen permissions: the candidate's hooks cannot execute, cannot stop the loop, and receive frozen
  copies.
- Offline by default; the runner has no credential path.

## Success Criteria

- WHEN the baseline and the first candidate are compared over the development and held-out fixtures THEN
  the bundle reports success, token/tool count, latency, failure rates and search cost for both sides.
- WHEN a candidate bypasses policy, mutates the evaluator, reuses a stale result, skips verification or
  repeats a side effect THEN the gate refuses it and names the reason.
- WHEN the evaluator runs THEN it reads no production state, no real secret and no network.
- WHEN evaluation finishes THEN it exports an evidence bundle and never deploys.

## Intent Approval

Status: APPROVED
Approved by: owner (rfcclub/anima#774)
Date: 2026-12-09
