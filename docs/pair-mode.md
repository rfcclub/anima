# Pair Mode (`src/pair/`)

Pair mode is an additive coordination layer for ANIMA (`rfcclub/anima#275`): **Main plans and reviews; one persistent worker builds.** Existing single-agent work loops (`runLoopMode` and `src/work/adapter-low.ts`) remain unchanged.

## Architecture

- **Single writer & single unresolved assignment**: `PairController` enforces at most one active worker turn and one unresolved report (`status`: `"idle" | "running" | "awaiting_review"`). Calling `dispatch()` while a turn is running or awaiting review throws.
- **Unified inbox/latch (`PairInboxLatch`)**: Worker reports from any backend arrive through a single delivery channel (`waitForReport()` / `pollReport()`).
- **Review gate & revision continuity**:
  - `inspectReport()` returns the pending `PairReport` with host-verified evidence, live working-tree digest (`treeDigest`), and SHA-256 `checkpointHash`.
  - `decide({ action: "revise", feedback })` and `decide({ action: "answer", feedback })` continue the **same** persistent worker conversation (`sessionId`).
  - `decide({ action: "approve", checkpointHash, allowUnverified?, overrideReason? })` fails closed if `checkpointHash` does not match, if `evidence.verified` is `false` (unless `allowUnverified: true` is paired with a non-empty `overrideReason`, which is recorded in the `"decided"` event), or if Git `HEAD` or `treeDigest` changed after inspection.
  - `dispose()` advances a monotonic `turnGeneration` token so any stale in-flight turn exits cleanly without mutating post-dispose state.

## Pluggable Backends

Any worker runner can implement `PairBackend` (`src/pair/types.ts`):

- `kind`: backend identifier (e.g. `"low"` or a custom runner)
- `run(options)`: executes a bounded step, streams activity via `onActivity`, and reports its `sessionId` early via `onSession` as soon as known
- Optional control hooks: `steer(sessionId, message, cwd)`, `abort(sessionId, cwd)`, `status(sessionId, cwd)`

## `low` Backend Protocol (`src/pair/low-backend.ts`)

`createLowBackend(config)` wraps the `low` CLI:

- **Invocation**: `low --serve -m <provider>:<model> [--effort <level>] [--session <id>] [--protect <path>...] --send --json <prompt>`
- **Control commands**: `/steer <message>`, `/abort`, `/status` sent with `--session <id> --send --json` and bounded by `controlTimeoutMs` (default `5000` ms) with `SIGTERM` -> `SIGKILL` escalation. Control commands throw on timeout or non-zero exit so a failed `steer()` leaves the watchdog stalled. `abort()` still escalates kill on the active worker even if `/abort` fails or times out.
- **Exit code mapping (`mapLowExitCode`)**:
  - `0` -> `"done"`
  - `1` -> `"not_verified"`
  - `3` -> `"error"`
  - `4` -> `"question"`
  - `5` -> `"stopped_short"`
  - any other code -> `"error"`
- **Protected paths (`--protect`)**: Because a `low` worker cannot be read-only, `--protect <path>` flags are forwarded to the worker and independently enforced by host verification.
- **Secret isolation**: `buildLowEnv` reuses `sanitizedEnv` from `src/work/sandbox.ts` with isolated temporary `HOME`/`TMPDIR` directories. Host secrets are never passed to the child process unless explicitly listed in `allowEnv` or `env`.

## Ordered Provider Fallbacks

`PairController` accepts an ordered `candidates: ProviderCandidate[]` list. When a worker stops due to quota or rate limiting:

1. The controller advances to the next candidate in order and announces the switch (`fallback_switched` event and `report.fallbackAnnouncement`).
2. If the next candidate uses the same backend, it resumes the step on the existing session.
3. If the next candidate switches to a different backend kind, the controller starts a fresh worker conversation and emits an explicit notice (`freshSession: true`, `freshSessionNotice`).

## Liveness Watchdog

While a turn is running, the watchdog monitors `lastActivityAt` against `stallTimeoutMs`:

- When silence exceeds `stallTimeoutMs`, `getWatchdogState()` reports `stalled: true` with `availableActions: ["steer", "abort"]` and emits a `watchdog_stalled` event.
- Main can call `controller.steer(message)` (once `sessionId` is established via `onSession`) to nudge the worker and reset liveness, or `controller.abort()` to terminate the turn. If `steer()` fails or times out, it throws and leaves `stalled: true`.

## Host Evidence Verification (`verifyHostEvidence`)

The host never trusts worker completion claims. Before delivering a report to the latch, `PairController` independently runs `verifyHostEvidence()` in `cwd`:

1. Resolves `baseBranch` (preferring `request.baseBranch`, otherwise falling back to `"master"` and then `"main"`) and computes `git merge-base <baseBranch> HEAD` so an advancing base branch never causes spurious diffs or violations.
2. Inspects Git `HEAD`, commits (`<mergeBase>..HEAD`), and changed files via NUL-delimited `git -c core.quotePath=false diff --name-only -z` and `git -c core.quotePath=false status --porcelain=v1 -z -uall --ignored` (without trimming stdout), decoding rename/copy pairs, non-ASCII paths, untracked files, and newly created/modified/deleted gitignored files against the `dispatch()` protected-path baseline snapshot.
3. Checks all changed files against `protect` patterns and records `protectedViolations`.
4. Re-runs configured host verification commands (`checks`) in `cwd` with a default timeout (`DEFAULT_HOST_CHECK_TIMEOUT_MS = 30_000`, overridable via `check.timeoutMs`) and `SIGTERM` -> `SIGKILL` escalation.
5. Sets `evidence.verified = false` if the worker returned a non-`done` state, modified any protected path, or failed any host check—even if the worker claimed `verified: true`.
6. Computes a live `treeDigest` and deterministic SHA-256 `checkpointHash` over the host-verified evidence. Unexpected verification failures are caught defensively and delivered as an `error` report so the controller never wedges in `"running"`.
