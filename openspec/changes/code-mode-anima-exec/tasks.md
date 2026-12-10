# Plan: opt-in anima_exec code mode

- [x] Add RED tests in `__tests__/tools/code-mode.test.ts` for AC-1..AC-4 and record genuine assertion-failure RED (4 fail, 12 expect calls).
- [x] Implement `src/tools/code-mode.ts` (deterministic interpreter: `tool`, `pick`, `join` steps; bounded steps/program/saved/result sizes; every tool step through `executeTool`).
- [x] Wire the `anima_exec` definition in `src/tools/definitions.ts` and route it in `src/tools/executor.ts`, refusing it unless `policy.allowedTools` names it.
- [x] GREEN: focused test 4 pass; `__tests__/tools/` 218 pass, 0 fail.
- [ ] `bun run typecheck` and the turn-runner suites cannot run in this work tree: `node_modules` is absent and the shared copies are broken symlinks (`bun-types` missing, `@anima/continuity-core` missing). The base commit fails the same way (verified by stashing this change), so this is an environment gap, not a regression.
- [x] `bun scripts/publish-guard.ts . --public --since origin/master` reports no errors (1 warning: the names file is absent on this machine).

## Acceptance criteria mapping
- SC-1 (AC-1: one program, fewer provider rounds): `__tests__/tools/code-mode.test.ts` -> `[AC-1] a multi-step program runs in one tool round instead of one round per call`
- SC-2 (AC-2: read-only surface and bounds fail closed): `__tests__/tools/code-mode.test.ts` -> `[AC-2]`
- SC-3 (AC-3: policy parity and trace): `__tests__/tools/code-mode.test.ts` -> `[AC-3] a step is denied exactly as a direct call would be, and the trace shows it`
- SC-4 (AC-4: off by default, cancellation): `__tests__/tools/code-mode.test.ts` -> `[AC-4] off by default, and cancellation stops before the next step`
