# Decision-record pilot (#744)

Pilot a durable record of the orient/decide step at ONE existing decision point,
and measure whether it is useful and what it costs. The record is additive: it
does not change how the decision is made.

## 1. The decision point, and how a record is produced

**Decision point:** the garden tick engine's task dispatch, `TickEngine.tick()`
(`src/garden/tick-engine.ts`). For each idle agent the tick picks the next
claimable task via `GardenHub.claimTask`, then runs it through the existing
`runProgrammingLoop`, then records the result through `GardenHub.reportResult`
and the event log.

**How the record is produced at decision time** (`src/garden/decision-record.ts`,
wired in `TickEngine.tick`):

1. Before claiming, `TickEngine` asks `GardenHub.claimableTasks(agentId)` (a new
   read-only view; `claimTask` uses the same predicate) for the options it could
   take.
2. `GardenHub.claimTask` then takes one option exactly as before.
3. A `DECISION_RECORDED` event is appended to the existing garden JSONL log with:
   - `chosen` — the task id taken (the chosen option),
   - `alternatives` — the other claimable task ids (the options considered),
   - `rationale` — one sentence naming the rule and why the others were deferred,
   - `expected` — what the decision is expected to produce (`"done"`),
   - `actionRef` — the task id the decision triggered (the link to the action),
   - `decisionId` — the event id; `timestamp` — the event timestamp,
   - `evidence` — the claimable-set size and the task's claimed status.
4. Claim, the execution-state transition and the budget charge stay adjacent,
   with the audit write after them: the record can be slow (or fail) without
   changing which task is claimed next, even when two ticks overlap.
5. The action runs unchanged.

## 2. Reuse investigation (closed)

**Jev `choice`** lives in `packages/identity-runtime/src/jev-choice.ts`
(`decideQueryChoices`). Investigated and **not reused**:

- It is a remote TypeSafe transport: it POSTs a query and static questions to
  `https://api.typesafe.ai/v1/systemone` and needs `TYPESAFE_API_KEY` + network.
- It returns `{ choice, confidence, probabilities }` computed by a model; it is a
  text-classification decision API. The garden dispatch choice is an in-process
  queue ordering (`find` over pending tasks) — no model call is involved and the
  choice does not change.
- It keeps no durable record itself and has no outcome-link concept.
- Its consumers (`bruno-recall-policy.ts`, `recall-dispatcher.ts`) use it only for
  query routing.

**Smallest existing typed record used instead:** `GardenEvent` — the record type
already written by the tick engine (`TICK_ACTION`), the programming loop and the
autonomy ladder, stored by `JsonlGardenEventStore`. The three new event types
(`DECISION_RECORDED`, `DECISION_OUTCOME`, `DECISION_RECORD_FAILED`) are members of
the existing `GardenEventType` union and the existing validator's set — **no schema
migration, no new store, no new engine, no SQLite**. The garden JSONL log is the
right home because the decision and its outcome are already garden events in that
log; the SQLite work store holds castle work rows, which this pilot does not use.

## 3. Outcome link (expected vs actual)

After the action settles, `TickEngine` appends a `DECISION_OUTCOME` event carrying
`decisionId`, `actionRef`, `expected`, `actual` (`"done"` | `"blocked"` | `"error"`)
and `outcomeEventIds` — the ids of the existing outcome events the programming loop
already wrote (`VERIFY_RESULT`, `HANDOFF_WRITTEN`, `BLOCKER_REPORTED`). No new
outcome path is created; the link points at the existing one.

If `dispatch` or `hub.reportResult` throws, the decision would otherwise never
receive an outcome and read as pending forever, indistinguishable from an
in-flight decision. The action path is therefore wrapped: on an exception the
tick writes a `DECISION_OUTCOME` with `actual: "error"` and `error: <message>`
(the thrown action produced no outcome event to cite, so `outcomeEventIds` is
empty and the message is the evidence), then rethrows unchanged. The dispatched
action, its budget charge and the exception leaving `tick()` are all unaffected;
only the audit is completed.

Both audit payloads are validated at the store's write boundary, together with the
existing event types: a decision or outcome row missing a field the report reads
(or a non-error outcome with no `outcomeEventIds`, or an error outcome with no
`error`) is rejected where it is written. An `actual: "error"` outcome may have
written no outcome event at all (the action threw), so an **empty**
`outcomeEventIds` array is accepted there — but the array itself is still
required, every id in it must be a non-empty string, and the error text is
required as the evidence. The report also normalises a missing array to `[]` on
read, so a legacy or hand-written row can never abort the window.

## 4. Reading the record with existing tools

The log is JSONL: `jq '.type'`, `grep DECISION_`, or the read-only report helper
shipped with the pilot:

```sh
bun scripts/decision-report.ts --path <events.jsonl> --project anima
```

It prints one line per decision with `chosen/expected/actual/match` (plus
`error=<message>` when the action path threw) and the rationale, plus totals
(decisions, withOutcome, matched, mismatched, pending, invalid, recordFailures,
duplicateOutcomes, bytesPerDecision).

The report is a *reader*, so it must not throw on a log it did not write. A
missing or malformed audit row is carried through the store's read boundary
unvalidated and reported as an `issue` line (`invalid-record`, `invalid-outcome`,
`unlinked-outcome`, `duplicate-outcome`) instead of aborting the window. An
outcome only counts when its `project`, `actionRef` and `agentId` match the
decision it claims, so a stale or hand-written outcome cannot be attributed to
another agent; two outcome rows for one decision are reported as a conflict (the
first is used) rather than silently taking the last.

## 5. Recording failure

A failed `DECISION_RECORDED` (or `DECISION_OUTCOME`) write is caught and surfaced
as a `DECISION_RECORD_FAILED` event (`decisionId`, `actionRef`, `error`). The
decision, the action and its outcome are unchanged.

Surfacing the failure through the same sink cannot help when the sink itself is
unavailable, so the tick also tallies every audit failure outside the store:
`TickReport.auditFailures` counts failed audit writes and `auditLost` counts
those whose failure event could not be written either. Both are carried in the
tick's existing `TICK_ACTION` event, and a lost write additionally emits one
bounded `console.warn` line. A reader can therefore always tell that evidence
was lost, even when nothing about the audit was persisted.

## 6. Pilot window: usefulness and overhead

Fixture run of a bounded window (three ticks over the same hub, one task whose
verification fails) through `TickEngine.tick` and the shipped report:

```
decisions=3 withOutcome=3 matched=2 mismatched=1 pending=0 invalid=0 recordFailures=0 duplicateOutcomes=0 bytesPerDecision=1009
tick-2  chosen=task-ok  expected=done actual=done    match=true
tick-9  chosen=task-bad expected=done actual=blocked match=false
tick-16 chosen=task-ok2 expected=done actual=done    match=true
```

**Usefulness — did it change or expose anything?** In this window the record
exposed one concrete mismatch that the tick report alone does not attribute: the
dispatch that chose `task-bad` expected `done` and got `blocked`. Reading past
records, an operator can see the rule that produced the choice ("first queued
claimable task") and that the rule is queue order, not task quality — a rationale
that was previously implicit and is now defensible-or-not on the record. The
record did not change a later decision in this window (the rule is deterministic),
so the observed benefit is **reviewability / auditability**, not a decision change.

**Overhead (measured on this machine):**

- Size: **~1.0 kB per decision** (986–1009 B: `DECISION_RECORDED` ≈ 684 B +
  `DECISION_OUTCOME` ≈ 302 B), against a `TICK_ACTION` event already written each
  tick. A pilot-scale log (say 10k decisions) would add ≈ 10 MB.
- Time (single local run of the test fixture on a developer laptop with the JSONL store; timings vary by machine and run, so treat them as order of magnitude only): appending the record + outcome costs a median **≈ 0.25 ms** (p90 ≈ 1.5 ms)
  per decision, versus ≈ 0.10 ms (p90 ≈ 0.54 ms) for the `TICK_ACTION` write
  alone — ≈ 0.15 ms of added latency per decision, negligible next to a dispatched
  task (the fixture's three ticks ran 3–9 ms end to end).
- Complexity: one small module (`decision-record.ts`, record/outcome/report
  helpers), one read-only hub method (`claimableTasks`), three event-type members,
  and the wiring in `TickEngine.tick`. The ordering rule that keeps the audit write
off the claim/budget-charge path adds no code. No schema, store or engine.

## 7. Recommendation

**Keep, for this one decision point, at pilot scope.** The evidence supports
reviewability at ~1 kB and ~0.1 ms per decision with no change to the decision or
its outcome. It did not change a decision in the window, so there is no evidence
for a broader rollout; extend the window or add a second decision point as a
separate, separately approved step.
