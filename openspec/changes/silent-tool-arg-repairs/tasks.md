# Plan: silent tool-argument repairs from near-misses

- [x] Add RED tests in `__tests__/work/arg-repairs.test.ts` covering AC-1..AC-7 (including exact rejection matching, semantic failure with present shape defect, observable metric reporting, version-1 JSON format + in-process merge safety and corrupt-file quarantine, no Levenshtein guessing, permission non-widening, and off-by-default profile wiring).
- [x] Run `orca record-red silent-tool-arg-repairs` to record genuine failing mapped assertions before implementation.
- [x] Implement `src/work/arg-repairs.ts` (schema digest, deterministic shape classifier + strict rejection matcher, bounded per-agent/catalog version-1 store with sync read-modify-write, corrupt-file quarantine, and inspect/disable/delete controls, silent wrapper, and observable metrics).
- [x] Wire minimal opt-in `silentToolRepairs` (default `false`) in `src/work/config.ts`, `src/mesh-jobs/config.ts`, `src/work/executor.ts`, `src/work/runtime.ts`, and `src/work/production.ts`.
- [x] Run focused tests, `bun run typecheck`, `orca verify`, `orca gate-plan`, `orca gate-code`, and `publish-guard.ts`.
- [x] Recheck that the work lane has not re-armed the issue before handoff.

## Acceptance criteria mapping
- SC-1 (AC-1: learn unique shape error with evidence): `__tests__/work/arg-repairs.test.ts` -> `[AC-1] learns unique key, enum, and path-form shape errors only on matching rejection with evidence`
- SC-2 (AC-2: apply unambiguous repair once silently and log repair + metrics): `__tests__/work/arg-repairs.test.ts` -> `[AC-2] applies unambiguous repair once silently, logs work event and metrics, and drives repeated fingerprints to zero`
- SC-3 (AC-4: exclude semantic failures from learning): `__tests__/work/arg-repairs.test.ts` -> `[AC-4] excludes semantic failures from learning even when an extra unknown key is present`
- SC-4 (AC-5: drop repairs when tool schema digest changes): `__tests__/work/arg-repairs.test.ts` -> `[AC-5] invalidates stored repairs when tool schema digest changes`
- SC-5 (AC-3, AC-6, AC-7: tests cover learn, apply, ambiguity refusal, semantic exclusion, invalidation, permission non-widening, and bounded/off-by-default controls): `__tests__/work/arg-repairs.test.ts` -> `[AC-3]`, `[AC-6]`, `[AC-7]`
