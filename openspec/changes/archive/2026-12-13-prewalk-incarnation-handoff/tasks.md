# Tasks: prewalk-incarnation-handoff — Slice 2 (retarget)

Branch-from-master rewrite of the @8f5937b design.md/tasks.md onto `origin/master` @a9e9afcbc602.
Old Slices 1–7 shipped as #910 "slice 1" (see mapping table + deviations D1–D4 in design.md);
old Slice 8 is renumbered **Slice 2** here. This slice = OpenSpec + benchmark harness/task-set
structure, **fake providers only, no live spend**. Live run later, separately approved
(task set / model pair / budget pending Thoor/Aria). Each step: capture the RED failure first,
then GREEN, then focused test + `bun run typecheck && bun run build`.

## Slice 2 — SC-4 reproducible evaluation harness (fake providers)

- [x] RED. Add `__tests__/work/fixtures/prewalk-evaluation.json` (fixed task set: seed tree, goal,
  pass predicate; tasks cover explore→plan→write, failed-first-mutation recovery,
  revise-on-executor) and `__tests__/work/prewalk-evaluation.test.ts` asserting the paired-report
  shape (same tasks + same limits for both profiles; per-task cost/tokens/wall-time/pass-rate
  fields). Run `bun test __tests__/work/prewalk-evaluation.test.ts`; confirm failure for the
  intended reason (harness/report absent).
- [x] GREEN. Build the harness in the test (no new production module unless a seam is missing):
  run each fixture task twice — single-model baseline profile and prewalk profile (walker+executor
  pins) — through the real `createSessionExecutor` path with scripted fake providers; collect
  `prewalk-spend` phase turns + `ProviderUsage` (unknown counts recorded as unknown, never
  zero-filled) + wall time + pass predicate over the final tree. Emit the paired report record.
- [x] Assert CI discipline: fake providers only — the test must fail if a live provider factory is
  constructed; keep `__tests__/work/no-live-calls.test.ts` green (no API hosts/fetch/`gh`).
- [x] Run `bun test __tests__/work/prewalk-evaluation.test.ts __tests__/work/prewalk.test.ts`,
  then `bun run typecheck && bun run build`.

## Test-hardening option (SC-3 count assert)

- [x] Optional, same slice: add an explicit count assertion on `prewalk-swap-failed` events in
  prewalk.test.ts:379's scenario (currently "recorded once" is structural via `swapAttempted`,
  executor.ts:322/326–327 — see design.md D4). If added, update design.md's SC-3 row from
  "structural" to "asserted"; do not claim it until it exists.

## Approved issue criteria (status after retarget)

- **SC-1** — Shipped (#910), jointly with SC-2 in prewalk.test.ts:297 (many-to-one): one confirmed
  mutation → one switch, same sessionId (:360), plan named in swap event; plan receipt is the
  `prewalk-plan` event + steering payload, not a store receipt (D3).
- **SC-2** — Shipped (#910): unplanned write withheld pre-dispatch, never lands (:343),
  plan-required message (:354).
- **SC-3** — Shipped (#910): walker continues (2 requests :401), reason "executor quota exhausted"
  recorded (:403–405); recorded-once is structural (D4) unless the hardening assert above lands.
- **SC-4** — **This slice**: fixed task set, same tasks/limits both profiles, paired
  cost/tokens/wall-time/pass-rate, fake providers in CI; live run separately approved. Fake
  numbers = plumbing proof only.
- **SC-5** — Shipped (#910): fake pair across prewalk.test.ts:297/:379/:408/:434
  (plan-required, successful swap, failed swap, revise-on-executor, compaction-on-return).

Chat sessions and non-code agents excluded. Pi runtime stays outside the native executor.

## Explicitly out of this slice

- Live-model evaluation run (needs Thoor/Aria approval of task set / model pair / budget).
- Sandbox-audit receipt reinstatement (D1), same-batch fencing (D2), store plan receipt (D3) —
  each a separate approved change if revived. Deviations are accepted-as-shipped per design.md,
  not silently inherited.

## Rollback

Disable prewalk for new work (omit walker pins; single-model behavior is the default path).
Retain plan/swap events; a checkpoint resumes under its trusted single-model fallback without a
second transcript or budget reset. The evaluation harness is test-only — removing
prewalk-evaluation files reverts it with no production residue.

## Closeout (2026-12-13, #276)

- [x] Retargeted the capability spec onto the work loop: `openspec/specs/prewalk-incarnation-handoff/spec.md`
  is now the current truth (mechanism slice 1 #910, evaluation slice 2 #912); the Soffio/Pi
  code-session scope is dropped.
- [x] Archived this change folder under `openspec/changes/archive/2026-12-13-prewalk-incarnation-handoff/`.
- Live-model evaluation remains separately approved (task set, model pair, budget); sandbox-audit
  receipt (D1), same-batch fencing (D2) and store plan receipts (D3) remain out of scope.
