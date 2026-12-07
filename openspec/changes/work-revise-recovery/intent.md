# Intent: work-revise-recovery

Source issue: `rfcclub/anima#781` (Slice 1a; approved intent, label `orca:approved`).

## Problem

A `revising` work whose revise job is never claimed or whose worker dies stays `revising` indefinitely and holds the issue dispatcher (`reviseWaiting`) so approved issues never start without manual database edits. Parked stalled works also need a safe, bounded operator retry path for every configured author (primary and `extraAuthors`) including expired prior jobs.

## Desired Outcome

Deliver Slice 1a (5 production files: `src/work/store.ts`, `src/work/reconciler.ts`, `src/work/consumer.ts`, `src/mesh-jobs/pipeline.ts`, `src/work/retry-revise.ts`) so that:
- Stalled `revising` works with no job progress past `reviseStallMs` (default 2 hours) and no open session are parked atomically as `blocked` (`"revise job stalled"`) with a `revise-stalled` event naming job, head, and elapsed time, without queueing a second revise job for the same head.
- The dispatcher's `reviseWaiting` (and `holdsSlot` for `revising`) ignores stalled `revising` works so new approved issues start on the next poll.
- Late reports from a stalled job (observed on Mesh or arriving as a late `revise` claim) record `revise-late-report` idempotently across ticks and restarts without reviving the parked work.
- `work retry-revise` accepts every configured author on `checkpointed` works and on `blocked` works whose `blockedReason` is specifically `"revise job stalled"`, preserving all existing checkpoint/tree/digest/PR/standing-review checks and allowing retries of `expired` prior jobs that have no active, reported, or foreign claims.

## Non-Goals

- Exposing `work.reviseStallMs` in `mesh-jobs.json` (`src/mesh-jobs/config.ts`) and forwarding it in `src/work/runtime.ts` (deferred to Slice 1b to stay within the 5-file Slice 1a ceiling).
- Changing reviewer approval/merge policy, re-running original implementation, or raising caps automatically.
- Database schema migrations (existing works keep their data; only new events and state moves are added).

## Constraints

- A revise job is never queued twice for one head while the prior job may still run.
- No automatic action touches a work tree whose branch or head differs from the recorded checkpoint.
- A work with an open session is never parked as stalled.
- Rollback plan: no database schema migration or config change; roll back cleanly with `git revert`.

## Intent Approval

Status: APPROVED
Approved by: owner (rfcclub/anima#781, label orca:approved)
Date: 2026-12-07
Spec Source: local:spec.md
Spec SHA-256: 207dc914198ecd646add778bb47ea8e1319ea428fc4f7a5af398da5f688c3d4e
