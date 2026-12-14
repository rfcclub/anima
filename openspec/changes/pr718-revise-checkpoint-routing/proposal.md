## Why

The start-work continuation preflight can block a revise session before the revise host-publish path is reached.

## What Changes

- Restrict limit-checkpoint continuation to start-work jobs.
- Exercise the routing with checkpointing configured for deadline and iteration-limit stops.

## Impact

The work consumer and its isolated fake-session tests change. No persisted schema or publication guards change.
