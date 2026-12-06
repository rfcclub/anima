## Why

An idempotent enqueue can return a job for an earlier pull request when a work reuses the same head. Treating the returned ID as proof of its target can record a dispatch that did not happen.

## What Changes

Pin the returned ID, read and validate the job, and defer acknowledgement when identity or state cannot be established. Retry reads the same job instead of sending a new one. A transaction fences the work and outbox operation before recording the event and completing it.

## Impact

The change affects normal revise dispatch in the work reconciler and its isolated regression tests. No schema migration or live operation is included.
