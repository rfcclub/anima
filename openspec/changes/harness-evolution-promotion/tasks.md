# Plan: reviewed promotion, profile routing and rollback of validated modules

- [x] Write the RED test `test/evaluation/harness-promotion.test.ts` (module absent: `Cannot find module`).
- [x] Implement `src/evaluation/promotion.ts`: receipt judgement, explicit stages, effect outbox, pins,
  monotonic admissions, approval-gated routing and the audit trail.
- [x] Add crash/restart-at-every-transition and no-mixed-version tests.
- [x] Run `bun test test/evaluation` (94 pass) and `bun build src/evaluation/promotion.ts`.
- [ ] Typecheck and full suite on a host with dependencies installed (`bun install` unavailable in this sandbox).
- [ ] Obtain independent review of the exact head before merge.

## Acceptance criteria mapping
- SC-1 (staged promotion, no self-deployment): the stage-order, approval and effect-outbox cases.
- SC-2 (stale/absent receipt refuses): the receipt-missing, receipt-stale and binding cases.
- SC-3 (pin per work, approved profile routing): the pin and route cases.
- SC-4 (rollback keeps checkpoint, admission; one apply): the rollback case.
- SC-5 (audit every decision): the audit-trail case.
- SC-6 (crash/restart at every transition): the restart describe block.
