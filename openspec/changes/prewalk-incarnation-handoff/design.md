# Design: Native work prewalk handoff — retargeted onto master (#276)

Retarget of the design originally on branch `coda/design-276-prewalk-incarnation-handoff`
(@8f5937b: design.md 17 lines, tasks.md 81 lines, Slices 1–8, SC-1..SC-5 at tasks.md:71–75).
That branch never reached master. PR #910 merged 2026-12-12T06:10:41Z (oid `a9e9afcbc602`,
head `aura/276-native-prewalk` 8e8b4b3) shipped the mechanism on master as
`src/work/prewalk.ts` + `__tests__/work/prewalk.test.ts` (plus wiring in `src/work/executor.ts`,
`src/agents/loop.ts`, `src/work/store.ts`, `src/work/config.ts`, `src/providers/interface.ts`,
`src/cost/ledger.ts`, `src/mesh-jobs/config.ts`, `src/work/runtime.ts`, walkers pinned via
`walkerProvider`/`walkerModel` in store). No `prewalk-incarnation-handoff` OpenSpec existed on
master before this change. This change is **Slice 2**: record the shipped-vs-spec truth and
define the SC-4 evaluation. Fake providers only; no live spend.

## Shipped-vs-spec mapping (verified on origin/master @a9e9afcbc602)

Old slice numbers are the @8f5937b tasks.md plan. Shipped gating: `isMutationToolCall`
(prewalk.ts:243), fail-closed — non-string/unparseable bash command → mutation (:249), catch →
mutation (:251), unknown tool → mutation (:254); read-only allowlist `isReadOnlyShellCommand`
(:222–240: ls/pwd/cat/head/tail/grep/wc/stat/which/dirname/basename, `file`, `rg`, `find`,
git status/diff/log/show/rev-parse/ls-files/branch with flag allowlists; metacharacters,
expansion and unclosed quotes fail closed). Gated at executor.ts:314 (`beforeToolCall`).
Events: `prewalk-plan` (executor.ts:311), `prewalk-mutation-blocked` (:315), `prewalk-swap`
(:331, carries the plan at :334), `prewalk-swap-failed` (:342), `prewalk-revise-executor`
(:263), `prewalk-compact-failed` (:300), plus `prewalk-spend` (:433, per-phase turn counts).

| Old slice (intent) | Shipped (#910, slice 1) | Evidence |
|---|---|---|
| S1 — immutable walker/executor pins in store | Shipped | `walkerProvider`/`walkerModel` columns (store.ts:36–37, migration :490), round-trip test prewalk.test.ts:282–293 |
| S2 — work-scoped plan + transition receipt, lease/generation fencing, recorded-once | Partially shipped, **different shape** (D3) | Plan lives in-session (`recordedPlan`, executor.ts:292) + `prewalk-plan` event (:311) + steering into swap event (:334); no store plan-receipt table, no lease/generation compare. Cross-session resume re-derives plan from events (:254–260) |
| S3 — trusted sandbox mutation outcomes; denied/failed/unknown never transition | Shipped, **different mechanism** (D1) | Swap trigger is executor `afterToolCall` returning `ok && isMutationToolCall(call)` (executor.ts:322–323) over the loop host outcome (`executeWithOutcome` ok / terminal-text classification, loop.ts:391–403); no sandbox audit marker. Failed edit does not swap: prewalk.test.ts:308–319, :354 |
| S4 — audited shell mutation receipt (work root + step id; stdout claims never count) | **Not shipped; superseded** (D1) | No receipt type exists. Non-read-only bash is simply classified a mutation fail-closed (prewalk.ts:246–254) and gated like write/edit; a *successful* such call post-plan triggers the swap via the same `ok` outcome. Stdout is never consulted as proof — `ok` comes from the host outcome channel |
| S5 — plan-gated mutations before dispatch, plan-required result | Shipped | `beforeToolCall` (executor.ts:306–320): invalid plan → handled `Error:` (:309); unplanned mutation → blocked with "record an execution plan first…" (:317); loop surfaces it as tool error without dispatch (loop.ts:385–386). Test: prewalk.test.ts:297–354 |
| S6 — switch model at next query, same session/transcript, hold later same-batch writes, lookup failure keeps walker + one failure event | Shipped, **one sub-clause dropped** (D2) | `pendingSwap` consumed after the turn's tool batch (loop.ts:476–490); swap once via `swapAttempted` set before try (executor.ts:326–327); same sessionId asserted (:360), exactly one `prewalk-swap` (:373). Lookup failure: walker continues, reason recorded (prewalk.test.ts:379–406). Dropped: same-batch fencing — the loop finishes the current batch before swapping |
| S7 — executor wiring + revise role + settle compaction in same budget | Shipped | Revise starts on executor unless `needsRewalkFromFeedback` (executor.ts:257–263; test :408–432); settle compaction after executor finishes (loop.ts:449–472), failure → `prewalk-compact-failed` without failing done (test :434–462); phase tracked via `req.work.phase` |
| S8 — reproducible evaluation, fake pair, paired metrics | **Shipped (Slice 2)** | Fixed fixture `__tests__/work/fixtures/prewalk-evaluation.json` + paired harness `__tests__/work/prewalk-evaluation.test.ts` (`meterProvider` -> `TokenLedger` -> `CostReporter`, fake providers only, live-provider guard) |

### SC mapping (many-to-one where the shipped tests combine criteria)

- **SC-1** (one confirmed mutation → one switch; same session/trajectory; phase event names the plan receipt): covered **jointly with SC-2** by prewalk.test.ts:297 ("plan-required, failed-mutation non-swap, atomic same-conversation swap, and compaction-on-return") — withheld write never lands (:343), "record an execution plan first" (:354), same sessionId on executor (:360), exactly one `prewalk-swap` (:373). Table entry is **many-to-one**, not 1:1. Plan receipt = `prewalk-plan` event + plan embedded in the swap event (executor.ts:334), not a store receipt (D3).
- **SC-2** (walker without plan: edit/write withheld before dispatch, plan-required message): same test :297 (see SC-1 note). Asserted at :343/:354.
- **SC-3** (executor lookup rejected: same walker continues under original caps, failure recorded once): prewalk.test.ts:379 — walker continues through a second post-failure mutation (`fallback2.txt`, 3 requests, `calls === 2`), failed detail `"executor quota exhausted"` recorded, and `prewalk-swap-failed` event count is **asserted** (`toHaveLength(1)`).
- **SC-4** (paired evaluation, fake in CI, live separately approved): **Shipped (Slice 2)** in `__tests__/work/fixtures/prewalk-evaluation.json` + `__tests__/work/prewalk-evaluation.test.ts` (fixed 3-task set, identical limits across single-model baseline and prewalk profiles, paired cost/tokens/wall-time/turns/pass-rate report with exact pricing/cache-read and failed-edit assertions, unknown-usage `NULL` discipline, live-provider rejection guard). The non-sandboxed guardrails, fixture validation, and unknown-usage checks run on every platform (including Linux CI), while the sandboxed `sbx` paired execution runs on sandbox-capable macOS runners (`/usr/bin/sandbox-exec`). Fake numbers = plumbing proof only; live run separately approved.
- **SC-5** (fake pair exercises plan-required, successful swap, failed swap, revise-on-executor, compaction): shipped as the four integration tests prewalk.test.ts:297/:379/:408/:434 (plus helper/config tests :130–294).

### Renumbering (explicit)

| Old @8f5937b plan | Lands as |
|---|---|
| Slices 1–7 (pins, plan store, trusted outcomes, shell receipt, gating, swap, executor/revise wiring) | **#910 "slice 1"** — shipped on master @a9e9afcbc602 (with deviations D1–D4 below) |
| Slice 8 (reproducible evaluation) | **Slice 2 (this change)** — harness + task-set structure on fake providers; live run later, separately approved |

Referenced-but-absent identifiers in the old plan do not exist on master and are not revived:
`maxStrongTurns`, `swap_back`, `projection` — 0 hits in prewalk.ts/executor.ts/prewalk.test.ts.
`RECORD_PLAN_DEFINITION` is at prewalk.ts:22. The old "Todo gap" note stands: the receipt regex
at production.ts:180 is an unrelated handoff-line parser, not a prewalk TODO.

## Deviations — named, not inherited silently

- **D1 (old S3–S4 sandbox-audit receipt): accepted-as-shipped.** The shipped mechanism classifies
  shell by fail-closed read-only allowlist and derives mutation success from the loop host's
  outcome channel (`executeWithOutcome.ok`, falling back to terminal error-text classification),
  gated at executor.ts:314. There is no sandbox audit receipt proving work-tree mutation, and no
  "supervised child completed" proof beyond that outcome. This retarget records D1 as
  **accepted-as-shipped for Slice 2**; reinstating an audit receipt is a separate approved change,
  not a silent inheritance from the old Slices 3–4. (Risk accepted: a mutating shell command
  whose host outcome reports ok but which did not actually mutate would swap early — the swap is
  to execution, not a privilege change, so blast radius is model quality, not write access.)
- **D2 (same-batch fencing, old S6): dropped.** Later same-batch mutations are **not** withheld
  after the first success; the loop completes the current tool batch, then swaps at the turn
  boundary (loop.ts:476). Accepted-as-shipped; batch fencing would need its own approval.
- **D3 (plan receipt in store, old S2): replaced by events.** No work-scoped plan/transition
  receipt table with lease/generation fencing. Plan durability is the `prewalk-plan` work event
  plus re-derivation on resume (executor.ts:254–260); swap names the plan in its event detail.
  Accepted-as-shipped.
- **D4 (recorded-once assertions): SC-3 asserted in Slice 2.** SC-3's `prewalk-swap-failed` recorded-once behavior is now explicitly **asserted** (`toHaveLength(1)` after a second post-failure mutation in `prewalk.test.ts:379`), while old S2's store transition-once remains structural via `swapAttempted` + event appends.

## Architecture (as shipped, for the record)

`src/work/prewalk.ts` owns plan parsing (`parseRecordedPlan`, bounds: outcome/verification
≤1000 chars, 1–20 steps), the `record_plan` tool definition, the fail-closed read-only shell
allowlist, `isMutationToolCall`, re-plan feedback detection (`needsRewalkFromFeedback`) and
executor steering text (`formatPlanSteering`). `src/work/executor.ts` (`loopAdapter`) composes
the callbacks: `beforeToolCall` records plans / blocks unplanned mutations, `afterToolCall`
arms the swap on the first successful post-plan mutation, `swapToExecutor` constructs the
executor provider once and appends `prewalk-swap` (or `prewalk-swap-failed` and stays walker).
`src/agents/loop.ts` consumes `pendingSwap` after the tool batch, switches provider/model for
the next request with steering injected, and runs settle compaction when an executor-swapped
session finishes. Pins: optional `walkerProvider`/`walkerModel` on the work record; absent ⇒
single-model behavior unchanged. Per-phase turns are counted and emitted as `prewalk-spend`.

## SC-4 evaluation definition (Slice 2 deliverable)

One fixed task set, two profiles, identical limits — comparison is paired per task:

- **Profiles:** (a) single-model baseline — executor model only, no walker pins, no record_plan;
  (b) prewalk — walker+executor pins as in #910. Both run the same tasks with the same
  `maxIterations`/deadline/tool caps.
- **Task set:** fixed fixtures under `__tests__/work/fixtures/prewalk-evaluation.json` (bounded,
  local work trees; each task: seed files + goal + pass predicate over final tree state/events).
  Tasks must exercise: explore→plan→write, failed-first-mutation recovery, revise-on-executor.
- **Metrics per task per profile:** wall time (ms), token usage (input/output incl. cache fields
  when reported by `ProviderUsage`, `src/providers/interface.ts:124–161`; unknown counts recorded
  as unknown, never zero-filled silently), provider turns split by phase (`prewalk-spend`
  walker/executor turns), pass/fail against the task predicate. Cost is reported only when a
  price source exists for the (fake) models — fake numbers are **plumbing proof only**.
- **Report shape:** one record per (task, profile) plus a paired diff summary. Deterministic
  fields asserted in CI; timing fields present and finite, not value-asserted.
- **Guardrails:** fake providers only in CI (existing `no-live-calls.test.ts` discipline — no real
  API hosts, no fetch, no `gh`); the harness must fail if a live provider is constructed. A live
  run (real model pair, real budget) is **separately approved** — task set, model pair and budget
  pending Thoor/Aria sign-off; this slice does not authorize spend.
- **No promised saving:** report observations without a target (per old Slice 8 criterion).

## Non-goals

Chat sessions, persona-memory changes, separate transcripts, external-adapter rollout, live
evaluation runs, sandbox-audit receipt reinstatement (D1), same-batch fencing (D2), store plan
receipts (D3) — each needs its own approved change if revived.
