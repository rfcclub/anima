# Intent: silent-tool-arg-repairs

Source issue: `rfcclub/anima#277` (approved intent, label `orca:approved`).

## Problem

Weaker executor models make near-miss tool calls: a path in the wrong form, a key with the wrong case, or an enum value spelled differently. Each miss costs a whole model turn and often triggers a retry loop. Because nothing remembers a unique shape miss, the same mistake repeats across sessions.

## Desired Outcome

Learn silent catalog-argument repairs from unique near-misses:

- Classify each failed tool invocation. Only invocation-shape failures are candidates (unknown key, wrong enum value, path form). Never promote semantic failures: a non-zero shell exit, an edit that did not match, a file that does not exist, or a type error in a script.
- Store a local, bounded, inspectable, agent/catalog-scoped table mapping spilled value to declared value with the evidence that produced it, keyed by tool schema digest so a schema change invalidates stale entries.
- Apply a repair only when it is unambiguous and the original call was rejected for exactly that reason; record every applied repair in the work event log.
- Do not rewrite prompts, guidelines, or `AGENTS.md`; the repair is invisible to the model apart from the corrected result.
- Track repeated invocation fingerprints so repeated near-miss fingerprints trend to zero.

## Non-Goals

- Shrinking or hiding tool capabilities to match observed usage. All declared actions and enum values remain available.
- Fixing semantic mistakes or guessing what the model meant.
- Cross-agent or cross-tenant sharing of repair tables.

## Constraints

- Repairs never widen permissions: every repaired call goes through the exact same sandbox, policy, and lease/generation gates as any un-repaired call.
- Table is local, bounded in size, and inspectable; an operator can disable or delete entries.
- Off by default for the first release; enabled explicitly per work profile.

## Success Criteria

- WHEN a call is rejected for a unique, learnable shape error THEN a candidate is recorded with its evidence.
- WHEN the same near-miss recurs and the repair is unambiguous THEN the call succeeds once and the repair is logged.
- WHEN the failure is semantic (shell exit, edit miss, missing file) THEN nothing is learned.
- WHEN a tool schema digest changes THEN its repairs are dropped.
- Tests cover learn, apply, ambiguity refusal, semantic exclusion, and invalidation.

## Intent Approval

Status: APPROVED
Approved by: owner (rfcclub/anima#277, label orca:approved)
Date: 2026-12-06
