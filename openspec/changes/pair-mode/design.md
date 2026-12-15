# Design: Pair Mode (rfcclub/anima#275)

## Overview

`src/pair/` implements an additive pair coordination layer (`Main plans and reviews; one persistent worker builds`) leaving single-agent loops untouched.

## Components

1. **Contracts & Exit Mapping (`src/pair/types.ts`)**:
   - `PairReportState`: `"done" | "not_verified" | "error" | "question" | "stopped_short"`.
   - Pluggable `PairBackend` interface + `PairInboxLatch` single delivery channel.
   - Single-writer, single-unresolved-assignment lock semantics.

2. **`low` CLI Backend (`src/pair/low-backend.ts`)**:
   - Maps `low` exit codes (`0 -> done`, `1 -> not_verified`, `3 -> error`, `4 -> question`, `5 -> stopped_short`, fallback `error`).
   - Passes `--protect <path>...` to constrain mutable `low` workers on protected paths.
   - Strips host secrets via `sanitizedEnv` (reusing `src/work/sandbox.ts`), forwarding only explicitly configured environment variables.
   - Supports `--session <id>` resume, `/steer`, `/abort`, `/status`, and streams activity timestamps to the watchdog.

3. **Pair Controller, Watchdog & Ordered Fallback (`src/pair/controller.ts`)**:
   - **Inbox / Latch**: Normalizes reports from any backend into a single `PairInboxLatch` (`waitForReport` / `pollReport`).
   - **Host Evidence Verification**: Independently inspects Git commits on branch (`git log base..HEAD`), `git diff --name-only` against protected paths, and re-runs configured host verification checks, rejecting false worker claims.
   - **Revision Continuity**: `revise` and `answer` resume the same worker `sessionId` (`--session <id>`); `approve` verifies `checkpointHash` before clearing the unresolved assignment.
   - **Ordered Fallbacks**: On quota or rate-limit failure, advances to the next candidate in ordered `fallbacks`, announces the switch, and resumes on the same backend session — or starts a fresh conversation with explicit notice when switching to another backend.
   - **Liveness Watchdog**: Tracks worker output silence; marks worker stalled past `stallTimeoutMs` and offers `steer()` or `abort()`.

## Rollback Plan

Pair mode is a standalone additive module (`src/pair/`) with zero database migrations or default loop changes. Revert with `git revert`.
