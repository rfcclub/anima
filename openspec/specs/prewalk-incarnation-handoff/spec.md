# Prewalk for work sessions — capability spec (#276)

Current truth for native prewalk in the ANIMA work loop. Shipped mechanism: slice 1 (#910,
`src/work/prewalk.ts` + walker/executor wiring in `src/work/executor.ts` and `src/agents/loop.ts`);
evaluation harness: slice 2 (#912, `__tests__/work/prewalk-evaluation.test.ts`). Retargeted from the
Soffio/Pi code-session scope of the original prewalk-incarnation-handoff change onto the work loop;
see `openspec/changes/archive/2026-12-13-prewalk-incarnation-handoff/` for the shipped-vs-spec
mapping and deviations D1–D4. Chat sessions and non-code agents are out of scope.

## Requirements

### Requirement: Plan-gated mutation in the walker phase
Before a valid plan is recorded, the walker phase SHALL withhold mutation tool calls (write/edit/publish and any non-read-only bash, fail-closed) and return a plan-required result without dispatching the call. A `record_plan` call with a valid outcome, ordered steps (1–20) and verification records the plan and unblocks mutations.

#### Scenario: Unplanned write withheld
- **WHEN** the walker calls write/edit/publish, or bash that is not unambiguously read-only, before `record_plan` succeeds
- **THEN** the call does not run, the walker receives a "record an execution plan first" result, and a `prewalk-mutation-blocked` event is recorded

#### Scenario: Invalid plan does not unblock
- **WHEN** `record_plan` arguments fail validation (missing outcome/steps/verification)
- **THEN** mutations remain withheld and no plan event is recorded for that call

### Requirement: Atomic same-conversation swap on first successful mutation
After a plan is recorded, the first successful mutation SHALL swap provider/model to the executor at the next turn boundary, in the same live session (same sessionId, same transcript), exactly once. A failed mutation SHALL NOT swap. The executor turn receives plan steering; `record_plan` is no longer offered.

#### Scenario: First successful mutation swaps once
- **WHEN** the walker lands its first successful mutation after recording a plan
- **THEN** the next request runs on the executor model with the same sessionId, a `prewalk-swap` event names the plan, and exactly one such event exists for the session

#### Scenario: Failed mutation does not swap
- **WHEN** the first post-plan mutation fails (e.g. edit not found)
- **THEN** the walker continues and no swap occurs until a later mutation succeeds

### Requirement: Swap failure continues on the walker
If executor provider construction fails during the swap, the walker SHALL continue the same session under the original work caps, and the failure SHALL be recorded once with its reason (`prewalk-swap-failed`). The attempt is not retried within the session.

#### Scenario: Executor lookup rejected
- **WHEN** creating the executor provider throws (e.g. quota exhausted)
- **THEN** the walker keeps working in the same session, the specific failure reason is recorded once, and the session can still finish done

### Requirement: Revise starts on the executor unless re-planning is requested
A revise session SHALL start on the executor model unless review feedback explicitly asks for a new/revised plan, in which case it starts on the walker with `record_plan` available. When the executor continuation settles after a swap, compaction runs in the same transcript; a compaction failure is recorded (`prewalk-compact-failed`) and never fails the session.

#### Scenario: Plain revise on executor
- **WHEN** a revise session has no re-planning feedback
- **THEN** it starts on the executor, records `prewalk-revise-executor`, and offers no `record_plan`

#### Scenario: Re-plan feedback returns to walker
- **WHEN** review feedback explicitly asks to re-plan / redo the plan
- **THEN** the revise session starts on the walker with `record_plan` available

### Requirement: Reproducible paired evaluation (SC-4), fake providers only
The evaluation SHALL run the same fixed task set under identical limits for a single-model profile and the prewalk profile, and report paired cost, tokens, wall time and pass rate per task. Fake providers in CI prove the plumbing only; any live-model run requires a separately approved task set, model pair and budget.

#### Scenario: Paired fake-provider run
- **WHEN** the evaluation test runs in CI with fake providers
- **THEN** both profiles execute the same tasks with the same caps and the report carries paired cost/tokens/wall-time/pass-rate fields, with no live calls
