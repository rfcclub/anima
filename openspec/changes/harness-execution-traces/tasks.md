# Plan: structured execution traces and evidence-backed failure attribution

- [x] Add RED tests in `__tests__/work/execution-trace.test.ts` for trace identity and ordering, duplicate-sequence and restart handling, named missing data, redaction of secrets/identity/private memory (column and free text), bounded events and detail, the bounded sink, one fake-provider fixture per failure class, the unknown class, passing/failing trajectory comparison, and collection from the existing work store.
- [x] Run the suite on the absent module and keep the import failure as the RED record.
- [x] Implement `src/work/execution-trace.ts`: `buildExecutionTrace` (versioned, ordered, bounded, redacted), `BoundedTraceSink`, `classifyFailure` (evidence references, confidence, machine-readable repair hypothesis, `modelBlame: false`), `compareTrajectories`, and `traceFromStore` over the existing `WorkStore` reads.
- [x] Run focused tests, the neighbouring work-store suites, and a build of the new module.
- [x] Record the pre-existing environment failures (sandbox-exec not permitted) rather than fixing them.
- [x] Second review round: an unverified receipt is treated as absent by the loop and premature-completion checks (it is the builder's way of saying the receipt names no session); every missing value normalizes blank-to-absent the same way; the detail bound is raised to the truncation marker's own serialized size so the reported bound is never violated; trajectory comparison walks the whole of both runs and reports an extra sequence on either side, with the absent side `null`.
- [x] Review round: a recorded pull request is metadata, not a verifier receipt (an observation must name the session and revision); a closed tool step stays `unknown`; a step with no work session is reported as unattributed; redaction covers every free-form field and no longer over-redacts operational counters; the whole trace (diagnostics and receipt detail included) is bounded and limits are validated; the quota fallback cites the stop event and the runtime-fault matcher is anchored; harness identity compares field by field.

## Acceptance criteria mapping
- SC-1 (fake-provider fixture per failure class): `__tests__/work/execution-trace.test.ts` -> `failure attribution: one fake-provider fixture per class`
- SC-2 (redaction and bounded storage): `__tests__/work/execution-trace.test.ts` -> `execution trace: redaction by default`, `execution trace: bounded storage`
- SC-3 (ordering, restart and missing data): `__tests__/work/execution-trace.test.ts` -> `execution trace: versioned and ordered`
- SC-4 (compare passing and failing trajectories): `__tests__/work/execution-trace.test.ts` -> `passing and failing trajectories`
- SC-5 (machine-readable repair hypothesis with module scope): `__tests__/work/execution-trace.test.ts` -> `every class is machine-readable and every non-unknown diagnosis cites evidence`
- SC-6 (reuse existing trace infrastructure, no production behaviour change): `__tests__/work/execution-trace.test.ts` -> `collecting a trace from the existing work instrumentation`
