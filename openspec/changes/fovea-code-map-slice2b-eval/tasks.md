# Plan: run the fixed code-map corpus and report what it cost

- [x] Add RED test in `__tests__/work/code-map-eval.test.ts` covering EV-1..EV-8 and record genuine assertion-failure RED.
- [x] Implement `scripts/evaluate-code-map.ts` (CLI parser, text/JSON formatter, live-provider guard, harness seam).
- [x] Run focused tests, `bun run typecheck`, and hygiene checks.

## Acceptance criteria mapping
- SC-1 (`[EV-1]` text report): `__tests__/work/code-map-eval.test.ts` -> `[EV-1] the text report names both arms and reports iterations, tokens and wall time per task and in total`
- SC-2 (`[EV-2]` JSON report): `__tests__/work/code-map-eval.test.ts` -> `[EV-2] the JSON form is the structured report itself, so a run can be recorded`
- SC-3 (`[EV-3]` parser): `__tests__/work/code-map-eval.test.ts` -> `[EV-3] parses --json, --fovea and --suite, and refuses what it cannot honour`
- SC-4 (`[EV-4]` live-provider guard): `__tests__/work/code-map-eval.test.ts` -> `[EV-4] refuses a live provider before any session runs, and reports an unrunnable evaluation as unrunnable`
- SC-5 (`[EV-5]` measured run): `__tests__/work/code-map-eval.test.ts` -> `[EV-5] a measured run returns exit 0, the report, and the same report in JSON when asked`
- SC-6 (`[EV-6]` harness failure): `__tests__/work/code-map-eval.test.ts` -> `[EV-6] a harness that throws is exit 2, never a clean report`
- SC-7 (`[EV-7]` end-to-end): `__tests__/work/code-map-eval.test.ts` -> `[EV-7] the shipped corpus is measured end to end with a fake fovea binary`
- SC-8 (`[EV-8]` measured-but-all-failed): `__tests__/work/code-map-eval.test.ts` -> `[EV-8] a measured run where every run failed in both arms is exit 1, never a pass`
