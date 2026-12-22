# Intent: the `exec` codemode tool

Source issue: `rfcclub/anima#273` (approved intent, label `orca:approved`).

## Problem

ANIMA runs agent work sessions as a bounded tool loop. Each model turn issues one tool call, so multi-step work —
search, read, edit, run a check — costs one provider round trip and one slice of context per step. Exploration in
particular spends most of the session budget on one small call per turn.

## Desired Outcome

One programmable tool, `exec`, takes a short TypeScript script and runs it in an isolated guest. The script calls the
session's registered tools as typed async functions (`tools.read`, `tools.edit`, `tools.bash`), can combine them with
`Promise.all`, and returns one structured result. Type-checked before any side effect, so a mistake costs a tool
result, not a change on disk.

## Non-Goals

- A general-purpose interpreter or a way to run arbitrary host code.
- Replacing the individual tools; direct calls stay available.
- Network, filesystem or process access for the guest other than through granted tools.
- A sandboxed Python kernel (a possible later, optional kernel).
- Depending on the Pi runtime or a separate Fabric process.

## Constraints

- Nested tool calls pass through the same permission and approval gates as direct calls.
- Hard deadline, output cap and cancellation; partial output survives a timeout or error.
- The guest sees only tools the host grants for that session.
- Each nested call is recorded with its parent script.
- Results are structured values, not only text.
- Works inside the existing sandbox model of the Bun/TypeScript runtime.

## Success Criteria

- WHEN a script calls several tools in one `exec` THEN every call is gated, logged and returned in one structured result.
- WHEN a script exceeds its deadline THEN it is stopped and the output produced so far is returned.
- WHEN a script tries to reach the filesystem, network or a process outside granted tools THEN it fails closed.
- WHEN a script has a type error THEN it is reported before any tool runs.
- A fixed task set is run with and without `exec`, and the change in model turns and tokens is measured and reported.

## Intent Approval

Status: APPROVED
Approved by: owner (rfcclub/anima#273, label orca:approved)
