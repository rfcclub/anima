# Tasks: progress-aware work-loop observation

## SC-1: Distinct telemetry and cross-session history

- [x] Write failing tests in `__tests__/work/progress-guard.test.ts` for first observation, unchanged repeat, changed result, changed workspace state and comparison after a new valid session. Verify event classifications and streaks, and that raw arguments/results are absent.
- [x] Write failing tests for a stale generation and a mismatched claim, asserting distinct `stale` and `duplicate_worker` events and no mutation of the current owner's history.
- [x] Add an additive work-store observation table and transactional history update. Hash canonical call arguments and results; check the host signal and session/generation/claim before updating history. Emit bounded telemetry events without modifying existing fences.
- [x] Invalidate only the affected advisory cache entry when an observation becomes unknown, without deleting it. Test the invalidation and isolation from other works and calls across a store restart.
- [x] Add a bounded sandboxed state fingerprint over the host worktree, current branch and tracked/nonignored file contents. Never follow symlinks; any unavailable, unsafe, incomplete, timed-out or over-limit sample is `unknown` and cannot trigger enforcement. Test changed and unchanged contents, symlinks and bounded failure.

## SC-2: Observe-only and prospective false positives

- [x] Write failing tests proving that omitted and false enforcement produce telemetry for prospective interventions but no model warning or stop.
- [x] Classify exact operator-designated polling paths and shell commands, and a narrowly recognized read-only Git status command, as `polling`. Test unchanged polling past the threshold: telemetry identifies the would-be intervention as a false positive and no action occurs.
- [x] Persist only fingerprints and bounded labels; telemetry failure must not change the work session's result. Record an explicit observation-unavailable event for the external adapter, whose internal tools are not host-observable.

## SC-3: Explicit warning then stop

- [x] Write failing fake-provider loop tests for explicit enforcement: a warning appears in a later provider turn before any stop; a subsequent unchanged call stops as blocked after its tool marker is completed.
- [x] Test several repeated tool calls in one provider turn: they may schedule a warning but cannot stop before it is delivered. Test polling and unknown snapshots never warn or stop.
- [x] Add validated optional operator config for enforcement (default false), exact polling read paths and exact polling commands. Wire the guard to the in-process adapter's host-executed tool seam; preserve existing checkpoint and interruption handling.

## SC-4: Existing safety contracts

- [x] Run the unchanged lease/generation, work-store, step-marker, idempotency, reconciliation and executor tests alongside the new tests. Run typecheck and build.
- [x] Run executable `orca verify`, `orca gate-plan` and `orca gate-code`; preserve their actual receipts, including refusals and warnings.

## Review regressions

- [x] Capture failing tests for warning reset on changed and unknown observations and for clearing only the affected pending warning within a tool batch.
- [x] Capture failing tests for the per-session snapshot budget, slow snapshots and aborting a snapshot at expiry. Record a synthetic observer-off/on deadline comparison; retain enforcement disabled by default pending real baseline collection.
- [x] Capture failing cross-platform snapshot-logic tests, run actual sandbox cases only when available and add a macOS command that requires the real sandbox. A CI workflow would require a publisher with workflow permission.

## Current-head review regressions

- [x] Capture a RED test proving identical call keys get the same hash under different injected collations, then use locale-independent ordering.
- [x] Capture a RED test proving abort after child exit never signals a reused PID; also test a live guardian kills its own process group. Transfer abort over the guardian's pipe instead of signalling a remembered group PID.
- [x] Capture RED tests for a validated, operator-configurable snapshot budget and verify the executor honors it. Preserve the existing one-second default and document that exhaustion disables enforcement until the next session.
- [x] Capture a RED test for handoff enforcement after rebasing, then keep observation out of the separate handoff phase.
- [x] Run the relevant suites, typecheck and build after the rebase.

Before pushing, rerun Orca gates and compare publish-guard findings with the published master baseline.

### macOS snapshot startup regression
- [x] Reproduce the seven sandbox timeouts with original deadlines. On Darwin prefer Node from fixed system installation directories for the existing guardian and worker, keeping the same sandbox, control pipe and Bun fallback. Never resolve the runtime from the work tree or caller PATH.
- [x] Check the real sandbox, executor classifications, cancellation and budget tests without extending timeouts. Report unrelated master failures separately.
