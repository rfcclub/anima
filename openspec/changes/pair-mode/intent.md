# Intent: pair-mode

Issue: rfcclub/anima#275

Generated from the approved issue. The issue is the intent of record; its edit history is on GitHub.

## Problem

ANIMA runs agent work sessions in-process (a bounded tool loop with a sandboxed workspace) and has prompt modules called cartridges. A task is done by one agent loop; there is no persistent worker that keeps its conversation across revisions, no explicit review gate between a planner and a builder, and steering, liveness and fallback are ad hoc.

## Desired outcome

A pair mode modelled on pi-fabric-pair: **Main plans and reviews; one persistent worker builds.** Main sends a bounded task; the worker implements it and returns a report with code evidence; Main inspects the result and answers, asks for changes, or approves; the same worker (same conversation) continues. The worker backend is pluggable. One backend is the `low` agent (`low --serve -m <provider>:<model> --effort <level>`, tasks through `low --send --json`, `--session <id>` to resume, `/steer`, `/abort`, `/status`); its exit codes map to the report state (0 done, 1 not verified, 3 error, 4 asked a question, 5 stopped short).

Parts: one writer and one unresolved assignment at a time; review gate with checkpoints; steering; a liveness watchdog; ordered provider fallbacks for quota and rate-limit stops; evidence the host verifies itself (commits found on the branch, checks re-run by the host) rather than the worker's claims.

## Non-goals

- Multiple concurrent writers.
- Depending on the Pi runtime; pi-fabric-pair is a design reference.
- Replacing the single-agent loop. Pair mode is an additional mode.

## Constraints

- The host never trusts worker claims; it validates commits and re-runs its own configured checks.
- A `low` worker cannot be read-only; the host enforces protected paths instead (`--protect`).
- Secrets stay out of the worker's environment unless explicitly passed.
- Backend choice is per worker and restart-bound; a fallback on the other backend starts a fresh conversation and says so.

## Success criteria

- WHEN Main sends a task THEN the worker report arrives through one latch/inbox regardless of backend.
- WHEN Main asks for changes THEN the same worker session continues with the revision.
- WHEN a provider stops on quota THEN the next ordered fallback resumes the step and the switch is announced.
- WHEN the worker stops responding THEN the watchdog marks it and offers steer or abort.
- Tests use a fake `low` process covering done, not verified, question, error and stopped-short.

## References

- pi-fabric-pair: https://github.com/asx8678/pi-fabric-pair (README, docs/low-backend.md)
- low: https://github.com/asx8678/low

## Intent Approval

Status: APPROVED

Date: 2026-12-13
