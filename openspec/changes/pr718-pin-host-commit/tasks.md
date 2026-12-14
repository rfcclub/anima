# Implementation Plan: Pin the host-created commit

## Task 1: Reproduce staging-ref substitution

Files: __tests__/work/guarded-revise-publish.test.ts.

- [x] Add a real-Git test that substitutes a same-parent revise commit after the host records its commit but before inspection; assert no push (SC-1).
- [x] Add a real-Git test that changes staging HEAD just before the start-work Git push; assert only the host commit reaches the local test remote (SC-2).
- [x] Run both tests on the unmodified implementation and retain the assertion failures.

## Task 2: Carry and enforce the pin

Files: src/work/publish-run.ts, src/work/publish-host.ts, src/work/publish.ts, src/tools/github-app.ts.

- [x] Pass the host-created SHA through the host publication path.
- [x] Validate and compare the pin at the GitHub tool boundary; push the immutable SHA. Preserve the revise parent and lease checks and the ordinary model-authored push (SC-1 to SC-3).
- [x] Test malformed pins, the two regressions and existing guarded publish paths. Run typecheck, build and relevant work tests; record the script failure and separate system-Bun builds.

## Verification

- [ ] Run Orca verification, plan and code gates; preserve exact verdicts and limitations.
- [ ] Update the knowledge graph and obtain the publication guard for the exact candidate before any push.
