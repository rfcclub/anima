# Intent: dr-watchdog-s2b-live-probes

Source issue: `rfcclub/anima#371` (approved intent, label `orca:approved`).

## Problem

The merged slice 2a (`rfcclub/anima#366`) evaluates supplied launchd and port observations but cannot obtain them from the host. An unobserved port or a guessed owner must not be reported healthy, or drive a repair.

## Desired Outcome

A small read-only probe module supplies bounded observations of configured launchd jobs and TCP listening ports. It identifies a listener as a configured owner only when its PID exactly matches that job's PID from the same collection. Probe errors and ambiguous ownership remain unknown, never an invented empty port or successful match.

## Scope and Direction

- Add `scripts/dr/live-probes.ts` and `scripts/dr/live-probes.test.ts`, with injected command execution, UID and timeout. Probe only configured owned labels via `launchctl print gui/<uid>/<label>` and configured TCP listening ports via `lsof`; do not invoke a shell.
- Return launchd output or null in the existing `LaunchdProbe` shape, and a per-port discriminated observation: either a complete `PortProbe` or `unknown` with a bounded, non-sensitive reason. A successful complete lsof query with no listeners is an empty list; a timeout, execution/permission failure, malformed or incomplete output, or inability to identify ownership is unknown. Document how the implementation distinguishes lsof's normal no-match exit from failure.
- Obtain launchd PIDs from the same collection. Render an exact configured label and PID into a `PortProbe` listener only when PID equality establishes that ownership; preserve a distinct PID for a known foreign listener. Multiple labels matching a PID, missing expected owner PID, or an unresolvable listener must remain unknown rather than being called foreign or healthy. IPv4/IPv6 records for the same PID remain recognizable as one process by the existing check.
- Keep this change to these two source/test files and its Orca change folder. The runner may consume the observations later; this slice does not wire or schedule it.

## Non-Goals

HTTP health/mesh-join probes, log-based presence and read-only queue checks are subsequent bounded intents; runner, restarts, config restore, notifications, CLI, install, live drills, deployment, and modification of existing checks are outside this intent. No change to the owned jobs or production configuration.

## Constraints

Bun/TypeScript; tests first with injected fakes, no real launchd, lsof, network, credentials or production writes in tests. Argument arrays only, configured labels/ports validated before invoking a process, bounded output and deadlines; do not include raw command output or secrets in errors. Unknown observations must not be passed to `checkPorts` as empty or valid listeners. No new runtime dependency.

## Intent Approval

Status: APPROVED
Approved by: aria-cc (reviewer; criteria derived from rfcclub/anima#371, approved by the owner)
Date: 2026-12-06
Spec Source: local:spec.md
Spec SHA-256: 13962655fe26ef899b86f2c3864bb9d971b8ea2d8e8451a272f55ece05635feb
