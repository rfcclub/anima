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
- **Control commands**: `/steer <message>`, `/abort`, `/status` sent with `--session <id> --send --json` in a dedicated POSIX process group (`detached: true`) and bounded by `controlTimeoutMs` (default `5000` ms) with process-group `SIGTERM` -> `SIGKILL` escalation and a 200ms post-kill stream drain cap so orphaned grandchildren holding pipes open cannot hang runs or control commands. Control commands throw on timeout or non-zero exit so a failed `steer()` leaves the watchdog stalled. `abort()` still escalates kill on the active worker even if `/abort` fails or times out, and `run()` guards `activeChild` cleanup by child identity.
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

1. Runs configured host verification commands (`checks`) first in `cwd` using `sanitizedEnv` with isolated temporary `HOME`/`TMPDIR` (forwarding only explicit `check.allowEnv` and `check.env`, never inheriting host secrets), bounded by `DEFAULT_HOST_CHECK_TIMEOUT_MS = 30_000` (overridable via `check.timeoutMs`) with process-group `SIGTERM` -> `SIGKILL` escalation and a 200ms post-kill stream cancel/drain cap. Running checks before workspace inspection ensures any check-induced mutations are captured consistently by `changedFiles`, `protectedViolations`, `verified`, and `treeDigest`.
2. Hardens every host `git` invocation with a sanitized environment (`sanitizedEnv`, isolated empty `HOME`, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_ALLOW_PROTOCOL=https:ssh:file`), neutral `-c` overrides (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `protocol.ext.allow=never`, `diff.external=false`, `core.quotePath=false`), and a 5-second timeout. Fails closed (`verified = false`) if `rev-parse --git-dir`, `config --list --null`, `rev-parse HEAD` (except a verified unborn empty repo), `ls-files -v -z`, `status`, `diff`, or `log` fails, if `executableGitConfig()` (`src/work/git-config.ts`) detects executable hooks, filters, textconv, or fsmonitor config, or if `ls-files -v -z` detects any `--assume-unchanged` or `--skip-worktree` tracked files.
3. Resolves `baseBranch` (preferring `request.baseBranch`, otherwise falling back to `"master"` and then `"main"`) and unions both `git merge-base <baseBranch> HEAD..HEAD` and `startingHead..HEAD` so neither an advancing base branch nor a fast-forward past a worker commit can hide changes.
4. Inspects Git `HEAD`, commits, and changed files via NUL-delimited `git diff --name-status -z -M -C --no-ext-diff --no-textconv` (capturing both source and destination paths of renames/copies) and `git status --porcelain=v1 -z -uall --ignored` (without trimming stdout).
5. Directly walks files matching `protect` on disk via `lstatSync`, opening regular files with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and re-verifying `fstatSync(fd).isFile()` before reading (never blocking on FIFOs or looping on character devices): symlinks are hashed by target (`symlink:<readlinkSync>`) without following, and regular files of arbitrary size (including `> 1 MiB`) are stream-hashed in bounded 64 KiB chunks. This catches `--assume-unchanged` / `--skip-worktree` tampering, edits past 1 MiB at identical size, symlink retargeting, and ignored/untracked creations or deletions against the `dispatch()` baseline snapshot.
6. Sets `evidence.verified = false` if any Git inspection step failed, executable Git config or hidden index flags (`--assume-unchanged` / `--skip-worktree`) are detected, the worker returned a non-`done` state, any protected path was modified, or any host check failed -- even if the worker claimed `verified: true`.
7. Computes a live `treeDigest` (using `git diff-index --raw -z HEAD`, `git ls-files -v -z`, and bounded streaming/symlink hashing rather than filter-invoking patch diffs) and deterministic SHA-256 `checkpointHash` over the host-verified evidence. `decide({ action: "approve" })` unconditionally verifies live `HEAD === evidence.headCommit` (including when `headCommit` was `null` in an unborn repo) and `treeDigest` stability. Unexpected verification failures are caught defensively and delivered as an `error` report so the controller never wedges in `"running"`.
