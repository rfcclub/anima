# Intent: prewalk-incarnation-handoff (#276)

Source issue: `rfcclub/anima#276` (OPEN, `orca:approved`, `assigned:aura`; no `claimed:*` label).

## Problem

Work sessions run one pinned model for both exploration/planning and implementation. A strong
walker model is wasted on cheap execution turns, and a cheap model is a poor planner.

## Desired Outcome

Ship the native two-model prewalk for work sessions: the walker explores read-only, records a
plan, and the first successful mutation swaps — atomically, between turns, in the same live
session and transcript — to the cheaper executor model. Slice 1 of that work already shipped in
PR #910 (master `a9e9afcbc602`). This change retargets the remaining scope onto master and
defines the reproducible evaluation (SC-4) that measures it, with fake providers only.

## Non-Goals

- Chat sessions, persona-memory changes, additional credentials, separate model transcripts.
- External-adapter (pi) rollout; pi-fabric stays documentation for the approach.
- Any live-model evaluation run in this slice: live runs need a separately approved task set,
  model pair and budget (pending Thoor/Aria).
- Reinstating the old sandbox-audit receipt design (see Deviations in `design.md`); that variant
  would need its own approved change.

## Constraints

- One live session/transcript: swap changes provider/model only at a turn boundary.
- Fail-closed gating: non-read-only shell is a mutation unless a plan is recorded.
- Evaluation numbers from fake providers are plumbing proof only — never evidence of savings.
