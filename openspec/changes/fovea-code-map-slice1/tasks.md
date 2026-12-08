# Plan: fovea code-map runner (Slice 1a)

- [x] Author Standard Orca spec and pass `orca gate-plan`.
- [x] Add RED tests in `__tests__/work/fovea.test.ts` covering AC-1..AC-4 and run `orca record-red`.
- [x] Implement `src/work/fovea.ts` and minimal opt-in `code_map` wiring in `src/work/tools.ts`.
- [x] Run focused tests, `bun run typecheck`, `orca verify`, `orca gate-code`, and hygiene checks.

## Acceptance criteria mapping
- SC-1 (sandbox args, TMPDIR, enforced output cap, descendant cleanup, untrusted framing): `__tests__/work/fovea.test.ts` -> `[AC-1] runs configured fovea inside sandbox with tmp-only writes, no network, output cap, descendant cleanup, and untrusted output framing`
- SC-2 (strict input and binary validation): `__tests__/work/fovea.test.ts` -> `[AC-2] fails closed on missing binary, invalid rev, flag-like query, or out-of-range budget`
- SC-3 (timeout, sampled RSS memory limit, independent outer bound, unproven cessation): `__tests__/work/fovea.test.ts` -> `[AC-3] enforces timeout, sampled RSS memory limit, independent outer bound, and cessation proof`
- SC-4 (off-by-default and opt-in tools.ts wiring): `__tests__/work/fovea.test.ts` -> `[AC-4] keeps code_map off by default in createWorkTools and wires it when opted in`
