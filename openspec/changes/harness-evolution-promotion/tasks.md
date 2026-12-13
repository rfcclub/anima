# Plan: reviewed promotion, profile routing and rollback of validated modules

- [x] Write the RED test `test/evaluation/harness-promotion.test.ts` (module absent: `Cannot find module`).
- [x] Implement `src/evaluation/promotion.ts`: receipt judgement, explicit stages, effect outbox, pins,
  monotonic admissions, approval-gated routing and the audit trail.
- [x] Add crash/restart-at-every-transition and no-mixed-version tests.
- [x] Run `bun test test/evaluation` (94 pass) and `bun build src/evaluation/promotion.ts`.
- [x] Review round 1: durable decision order + rollback fences a pending activation; `decisionId` as the apply
  port's idempotency key; incumbent kept apart from the candidate so a module can promote again; the receipt is
  verified against a `TrustedEvaluator`; `rollback` re-judges the receipt; accepted routes are audited; a refused
  rollback records `to: null`.
- [x] Run `bun test test/evaluation` after the review fixes (105 pass).
- [x] Review round 2: a non-finite or far-future `issuedAt` is refused as stale instead of staying fresh forever
  (a small clock skew is accepted); a drain claims a row with a conditional `pending → claimed` update before
  `apply`, so overlapping drains cannot apply one effect twice; each decision owns its own effect row, so a second
  rollback to the same known-good version is delivered again under a new `decisionId`.
- [x] Run `bun test test/evaluation/harness-promotion.test.ts` (33 pass) and `bun test test/evaluation` (109 pass).
- [ ] Typecheck and full suite on a host with dependencies installed (`bun install` unavailable in this sandbox).
- [ ] Obtain independent review of the exact head before merge.

## Acceptance criteria mapping
- SC-1 (staged promotion, no self-deployment): the stage-order, approval and effect-outbox cases.
- SC-2 (stale/absent receipt refuses): the receipt-missing, receipt-stale, binding and untrusted-provenance cases.
- SC-3 (pin per work, approved profile routing): the pin, route and accepted-route-audit cases.
- SC-4 (rollback keeps checkpoint, admission; one apply): the rollback and refused-rollback cases.
- SC-5 (audit every decision): the audit-trail case.
- SC-6 (crash/restart at every transition): the restart describe block.
- SC-7 (successive cycles): the "a module can promote more than once" describe block.
- SC-8 (durable effect order, idempotent apply): the "effect outbox" describe block, including an overlapping
  drain and a repeated restore to the same known-good version.
- SC-9 (future-dated receipt): the receipt-stale cases for a non-finite and a far-future `issuedAt`, plus the
  small-skew case that is still accepted.
