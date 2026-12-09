# Design: reviewed promotion, profile routing and rollback

A candidate is judged offline and its receipt is produced by the evaluator. The ledger's job is the *transition*
from evaluated to in-use, and nothing else.

- **Receipts.** `receiptDigest` is SHA-256 over the receipt's own fields, so a producer and the ledger agree on one
  encoding. `submit` and `advance` both call `receiptProblem`, which returns `receipt-missing`, `receipt-unverified`
  (digest does not cover the fields), `receipt-binding` (another module/version/policy, or `passed: false`) or
  `receipt-stale` (`now - issuedAt > policy.receiptMaxAgeMs`). Re-checking at every transition is what makes a
  stale receipt refuse a later stage, not only submit.
- **Transitions.** `advance(module, to, approval)` requires the exact predecessor stage (`stage-order` otherwise) and
  an operator approval for `rollout` and `active` (`approval-required` otherwise). `rollback` requires a stage that
  can route and a non-empty checkpoint id. The stage/version change and its audit row are one transaction.
- **Effects as an outbox.** A decision never calls the apply port. `active` and `rolled-back` enqueue an effect row
  keyed `<moduleId>:<version>:<stage>`; `deliverEffects` applies each pending row and only then marks it done, so a
  crash between the decision and the apply re-delivers once, and a delivered effect is never repeated.
- **Pins and admissions.** `work_pins` is keyed by work id: the first pin wins and a work pinned to one module can
  never be re-pinned to another. `admissions` is monotonic per `(account, work)` via `MAX`, so a rollback restores
  the module version without refunding or resetting a work's shared-account spend (#740).
- **Audit.** One append-only `promotion_audit` table records accepted and refused decisions, pins, routes and
  delivered effects. The private writer is `record`; the public reader is `audit`.

## Rollback plan

The feature is additive and off any live path: nothing imports the ledger from a provider, the trust root or the
tool layer. Reverting the commit removes the module and its test; the SQLite file it wrote is local runtime state
and can be deleted. No data migration exists to reverse.

## Test strategy

`test/evaluation/harness-promotion.test.ts` drives a fake apply port and an injected clock against a temporary
SQLite file: absent/stale/unbound receipts, the explicit stage order and approvals, the audit trail, the work pin,
approval-gated profile routing, and crash/restart (`close()` then reopen) at submit/shadow/rollout/active plus a
rollback that keeps the checkpoint, the admission and the single apply effect.
