# Intent: code-mode-anima-exec

Source issue: `rfcclub/anima#70` (intent only; approved direction).

## Problem

An ANIMA agent turn that needs N tool calls runs N provider round trips: each tool result goes back through the
model before the next call. Multi-step read/filter work pays N inference rounds of latency and tokens, and the
intermediate results pass through the context even when only a small derived value matters.

## Desired Outcome

An agent can express a multi-step plan as one short program that calls ANIMA tools, runs once under the agent's
existing tool policy, and returns only the final result to the model. Where it applies, several inference rounds
collapse into roughly one.

## Non-Goals

- Replacing the normal tool-call path or the TurnRunner migration.
- A general-purpose sandbox or arbitrary code execution outside ANIMA's tool surface.
- Pi/soffio code mode (tracked in the pi-soffio repository and #66).
- Claiming OS-level isolation without an enforcement mechanism.

## Constraints

- Program text and tool results are untrusted input; no credentials in programs or traces.
- Must not widen what an agent can do beyond its current ToolPolicy and approval requirements.
- Default off per agent; the existing loops are unchanged when disabled.

## Success Criteria

- WHEN a reference multi-step task runs as one program THEN it uses fewer provider rounds than the same task via
  direct calls.
- WHEN a program calls a tool or touches a path a direct call would be denied THEN the program is refused by the
  same policy check.
- WHEN a program calls several tools THEN every call appears in the returned trace.
- WHEN the feature is off THEN tool definitions and existing loops are unchanged.

## Intent Approval

Status: APPROVED (issue `rfcclub/anima#70`, driven by the work lane)
Date: 2026-12-11
