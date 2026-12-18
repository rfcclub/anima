# Plan: Pair Mode (rfcclub/anima#275)

- [x] Author OpenSpec change artifacts and pass `orca gate-plan pair-mode`.
- [x] Write RED tests in `__tests__/pair/pair-mode.test.ts` covering SC-1..SC-5 using a fake `low` CLI subprocess and pluggable mock backend.
- [x] Implement `src/pair/types.ts`, `src/pair/low-backend.ts`, `src/pair/controller.ts`, `src/pair/index.ts`, plus `docs/pair-mode.md`.
- [x] Verify focused tests, `bun run typecheck`, `orca verify`, `orca gate-code`, and `publish-guard`.

## Acceptance criteria mapping
- SC-1 (single latch/inbox across pluggable backends): `__tests__/pair/pair-mode.test.ts` -> `[SC-1] delivers worker reports through one latch/inbox regardless of backend`
- SC-2 (revision continuity on same worker session + checkpoint gate + single writer lock): `__tests__/pair/pair-mode.test.ts` -> `[SC-2] resumes same worker session on revision, verifies checkpoint on approve, and enforces single assignment`
- SC-3 (ordered quota/rate-limit fallback with announcement + fresh-session notice on backend switch): `__tests__/pair/pair-mode.test.ts` -> `[SC-3] advances ordered provider fallback on quota/rate-limit stop with announcement`
- SC-4 (liveness watchdog stall detection + steer/abort + host-verified evidence & secret isolation): `__tests__/pair/pair-mode.test.ts` -> `[SC-4] watchdog marks stalled worker and offers steer or abort while host verifies evidence and isolates secrets`
- SC-5 (fake low CLI covering exit codes 0, 1, 3, 4, 5 + --protect): `__tests__/pair/pair-mode.test.ts` -> `[SC-5] fake low process maps exit codes 0/1/3/4/5 and enforces --protect and secret isolation`
