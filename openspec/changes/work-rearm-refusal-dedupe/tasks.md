# Plan: report a refused re-arm once per head and reason

- [x] Add a RED regression in `__tests__/work/open-pr-rearm.test.ts`: three ticks of an unchanged refusal on the
      limit-block lift path append two extra events before the fix.
- [x] Share one refusal recorder between the re-arm path and the limit-block lift path so both dedupe on head and
      reason (`src/work/reconciler.ts`).
- [x] State the treatment of ignored build artifacts in the recovery tree check and pin it in
      `__tests__/work/recovery-tree.test.ts`.
- [x] Run the focused tests and the rest of the work-lane tests. Typecheck and `orca verify` could not run in this
      sandbox (no installed `bun-types`, and Orca verify requires a Vitest harness the repository does not use);
      both fail identically on the unmodified checkout, so they are reported rather than worked around.

## Acceptance criteria mapping
- SC-1 (one event for two or more ticks with an unchanged head and reason): `__tests__/work/open-pr-rearm.test.ts` ->
  `reports a refused re-arm once per head and reason, not on every tick` and
  `a failing tree is reported once per head and reason when the block is lifted, not every tick (#800)`.
- SC-2 (a head change appends a new event): `__tests__/work/open-pr-rearm.test.ts` ->
  `a refusal after a head change is recorded again (#800)`; a new reason is covered by the changed-reason step of
  the lift-path test above.
- SC-3 (ignored build artifacts count as an untracked tree): `__tests__/work/recovery-tree.test.ts` ->
  `an ignored build artifact and temporary test directory still count as an untracked tree`.
