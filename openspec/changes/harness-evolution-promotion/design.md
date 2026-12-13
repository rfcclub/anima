# Design: reviewed promotion, profile routing and rollback

A candidate is judged offline and its receipt is produced by the evaluator. The ledger's job is the *transition*
from evaluated to in-use, and nothing else.

- **Receipts.** `receiptDigest` is SHA-256 over the receipt's own fields, so a producer and the ledger agree on one
  encoding. `receiptProblem` returns `receipt-missing`, `receipt-unverified` (digest does not cover the fields),
  `receipt-binding` (another module/version/policy, or `passed: false`) or `receipt-stale`. A receipt ages out when
  `now - issuedAt > policy.receiptMaxAgeMs`; a non-finite `issuedAt`, or one dated more than a small clock skew
  ahead of the ledger, is refused as stale too, otherwise a far-future timestamp would make the age negative and
  the receipt would never expire.
- **Provenance.** A digest over caller-provided fields proves only consistency, never who issued the receipt. The
  ledger therefore takes a `TrustedEvaluator` and refuses with `receipt-untrusted` unless the receipt names that
  evaluator and the evaluator's own store has a record that matches the receipt field for field. `submit` and
  `advance` call `receiptProblem` on the stored receipt, so a receipt that is untrusted or stale refuses a later
  forward transition, not only the first. `rollback` deliberately does not: a stale or withdrawn receipt already
  blocks every forward stage, so gating the restore on it would trap a bad version live with no recovery path.
  Rollback needs what a recovery actually needs — an operator approval, a checkpoint id and a routable stage.
- **Transitions.** `advance(module, to, approval)` requires the exact predecessor stage (`stage-order` otherwise) and
  an operator approval for `rollout` and `active` (`approval-required` otherwise). `rollback` requires a stage that
  can route, an operator approval and a non-empty checkpoint id, and not a fresh receipt (see above). The
  stage change and its audit row are one transaction; a refused rollback records `to: null` because no stage changed.
- **Incumbent vs candidate.** `promotions` holds only the candidate decision (one at a time); `module_incumbents`
  holds the version in use and the checkpoint. `submit` replaces the candidate row when the last candidate is
  `candidate`, `active` or `rolled-back` (`promotion-in-flight` while it is `shadow`/`rollout`), so a module can run
  successive promotion cycles and rollback is not a dead end.
- **Effects as an outbox.** A decision never calls the apply port. Each accepted decision takes a durable
  sequence number (`promotion_counters`) and inserts one effect row stamped with that `decision_seq` and a stable
  `decisionId`; `deliverEffects` drains pending rows ordered by `decision_seq` and only then marks them done. Rows
  are keyed by an autoincrement `seq`, not by the module/version/stage triple, so two rollback cycles that restore
  the same known-good version enqueue two effects instead of collapsing into one. A rollback fences a pending
  activation it reverses (`superseded`), so an activation can never be applied after the rollback that replaced
  it, even when both share one millisecond.
- **Idempotent apply.** The apply port is called *at least once*; `decisionId` is its durable idempotency key. A
  crash after the port committed but before the row was marked done repeats the call with the same id and never
  commits a second external effect. Before `apply`, a drain claims the row with a conditional
  `pending → claimed` update, so two overlapping drains cannot both apply one effect; opening the ledger re-arms a
  claim left by a crashed process. The store is single-writer (one ledger per database file): the claim fences
  overlapping drains, not a second live process.
- **Pins and admissions.** `work_pins` is keyed by work id: the first pin wins and a work pinned to one module can
  never be re-pinned to another. `admissions` is monotonic per `(account, work)` via `MAX`, so a rollback restores
  the module version without refunding or resetting a work's shared-account spend (#740).
- **Audit.** One append-only `promotion_audit` table records accepted and refused decisions, accepted and refused
  pins and routes, delivered effects and superseded ones. An accepted `advanced`/`rolled-back` row names the
  operator whose approval backed it (`approved_by`, exposed as `approvedBy`; null for a dry-run shadow), and a
  `routed` row names the profile that was selected or refused (`profile`), so the audit answers *who* approved a
  rollout, an activation or a rollback and *which* profile a work was routed to. A store written before those
  columns existed gains them in place via `ALTER TABLE`. The private writer is `record`; the reader is `audit`.

## Rollback plan

The feature is additive and off any live path: nothing imports the ledger from a provider, the trust root or the
tool layer. Reverting the commit removes the module and its test; the SQLite file it wrote is local runtime state
and can be deleted. No data migration exists to reverse.

## Test strategy

`test/evaluation/harness-promotion.test.ts` drives a fake apply port and an injected clock against a temporary
SQLite file: absent/stale/future-dated/unbound/untrusted receipts (with a mock evaluator issuer), the explicit
stage order and approvals, approval attribution in the audit, rollback after the receipt expired or was withdrawn,
rollback armed only with an approval and a checkpoint, the routed-profile audit rows, the work pin, approval-gated
profile routing, decision-ordered effects with a same-millisecond activation+rollback, an overlapping drain that
must claim before it applies, a second rollback to the same known-good version as a new decision, a port that
commits then loses its acknowledgement, two successive promotion cycles for one module, and crash/restart
(`close()` then reopen) at submit/shadow/rollout/active plus a rollback that keeps the checkpoint, the admission
and the single apply effect.
