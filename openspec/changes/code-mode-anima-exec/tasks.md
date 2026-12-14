# Plan: opt-in anima_exec code mode

- [x] Add RED tests in `__tests__/tools/code-mode.test.ts` for AC-1..AC-4 and record genuine assertion-failure RED (4 fail, 12 expect calls).
- [x] Implement `src/tools/code-mode.ts` (deterministic interpreter: `tool`, `pick`, `join` steps; bounded steps/program/saved/result sizes; every tool step through `executeTool`).
- [x] Wire the `anima_exec` definition in `src/tools/definitions.ts` and route it in `src/tools/executor.ts`, refusing it unless `policy.allowedTools` names it.
- [x] GREEN: focused test 4 pass; `__tests__/tools/` 218 pass, 0 fail.
- [x] Review revision: RED for AC-5 (object-form size bound, bounded matcher, cumulative expansion budget) and AC-6
      (top-level `result` selector) — 3 failing; then GREEN: focused test 6 pass / 36 expect calls, `__tests__/tools/`
      220 pass, 0 fail. `args.program ?? args` keeps the advertised `result`; `parseProgram` now bounds the
      serialized arguments whatever their form and refuses over-long `where`; `pick` uses a literal matcher with
      `^`/`$` anchors instead of `RegExp`; a `Budget` charges substitution, tool output, filtering and joining before they run, and
      `codeModeCall` refuses oversized argument text before parsing it.
- [x] Review revision 2: RED for AC-7 (a refused step is flagged, its error text never becomes data) and AC-8 (one
      documented output cap) — 2 failing; then GREEN: focused test 8 pass / 48 expect calls. `MAX_RESULT_CHARS` is
      now the saved-value cap, a refused step saves nothing and is listed under `refused` with `ok: false`.
- [x] Review revision 3: AC-9 pins the reviewer's ReDoS repro (`where: "^(a+)+$"` over a 7,000-character line of
      `a`) to a bounded literal scan — 9 pass / 51 expect calls in the focused suite.
- [ ] `bun run typecheck` and the turn-runner suites cannot run in this work tree: `node_modules` is absent and the shared copies are broken symlinks (`bun-types` missing, `@anima/continuity-core` missing). The base commit fails the same way (verified by stashing this change), so this is an environment gap, not a regression.
- [x] `bun scripts/publish-guard.ts . --public --since origin/master` reports no errors for the files this change touches
      (warnings only: the names file is absent on this machine).
- [x] Review revision 3 is pushed as one commit on the work branch. Known caveat, not a content problem: this
      session's environment injects `user.email=anima-work@anima.invalid`, so that commit's author is not a noreply
      address and a scoped `publish-guard` run reports exactly one `email` error for it. The publish path refuses a
      force push, so the identity of an already-pushed commit cannot be rewritten from inside the session.


## Acceptance criteria mapping
- SC-1 (AC-1: one program, fewer provider rounds): `__tests__/tools/code-mode.test.ts` -> `[AC-1] a multi-step program runs in one tool round instead of one round per call`
- SC-2 (AC-2: read-only surface and bounds fail closed): `__tests__/tools/code-mode.test.ts` -> `[AC-2]`
- SC-3 (AC-3: policy parity and trace): `__tests__/tools/code-mode.test.ts` -> `[AC-3] a step is denied exactly as a direct call would be, and the trace shows it`
- SC-4 (AC-4: off by default, cancellation): `__tests__/tools/code-mode.test.ts` -> `[AC-4] off by default, and cancellation stops before the next step`
- Review finding (object-form bounds, bounded matcher, cumulative expansion): `__tests__/tools/code-mode.test.ts` -> `[AC-5] bounds the advertised object form, the matcher and cumulative expansion`
- Review finding (requested result preserved): `__tests__/tools/code-mode.test.ts` -> `[AC-6] returns the saved value the program names, not always the last step`
- Review finding (one documented output cap): `__tests__/tools/code-mode.test.ts` -> `[AC-8] the returned value is cut at the one documented cap`
- Review finding (a refused step is flagged, never returned as data): `__tests__/tools/code-mode.test.ts` -> `[AC-7] a refused step is flagged, and its error text is never returned as data`
- Review finding (no regex engine over model input): `__tests__/tools/code-mode.test.ts` -> `[AC-9] a catastrophic-backtracking pattern is a literal, so a pick cannot block the event loop`
