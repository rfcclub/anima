## ADDED Requirements

### Requirement: Receipt-bound promotion
A candidate SHALL be promotable only with an independent evaluation receipt whose digest covers its fields and
that is bound to the candidate's module, version and the promotion policy, and that is no older than the
policy's limit. The receipt SHALL also be checked against the trusted evaluator's own record of what it issued,
so a self-consistent receipt that the evaluator never issued, or one naming another issuer, is refused. The
receipt SHALL be re-judged at every promotion in the forward direction (`submit`, `advance`), not only at submit.
Rollback is the exception: it restores the known-good version without a receipt, because it is the recovery path
out of a bad version and a refused rollback would trap that version live. A receipt whose `issuedAt` is not a
finite number, or is dated materially ahead of the ledger clock, SHALL be refused as stale rather than treated as
fresh forever.

#### Scenario: SC-1 Absent receipt
- **WHEN** a candidate is submitted with no receipt
- **THEN** the submit is refused with `receipt-missing` and no promotion row exists.

#### Scenario: SC-2 Stale receipt at a later transition
- **WHEN** a receipt is fresh at submit and stale when the operator asks for rollout
- **THEN** the rollout is refused with `receipt-stale` and the stage stays `shadow`.

#### Scenario: SC-2b Future-dated receipt
- **WHEN** a receipt's `issuedAt` is far in the future or not a finite number
- **THEN** the submit is refused with `receipt-stale`, while a receipt only slightly ahead of the ledger clock is
  accepted.

#### Scenario: SC-3 Unbound receipt
- **WHEN** the receipt names another version, another policy digest, `passed: false`, or a digest that does not cover its fields
- **THEN** the submit is refused with `receipt-binding` or `receipt-unverified`.

#### Scenario: SC-3b Untrusted provenance
- **WHEN** the receipt is self-consistent but the trusted evaluator has no record for its id, or the receipt names
  another issuer
- **THEN** the submit is refused with `receipt-untrusted` and no promotion row exists.

### Requirement: Explicit staged promotion
A candidate SHALL move only through `candidate → shadow → rollout → active`, in order, and `rollout` and
`active` SHALL require an operator approval. No stage SHALL advance automatically.

#### Scenario: SC-4 Operator approval
- **WHEN** rollout or active is requested without an approval
- **THEN** it is refused with `approval-required`.

#### Scenario: SC-5 Stage order
- **WHEN** a stage is skipped
- **THEN** it is refused with `stage-order` and the stage is unchanged.

### Requirement: Pin and route
A work SHALL be pinned to a single module version for its whole life, and a work SHALL be routed only to a
configured profile marked approved.

#### Scenario: SC-6 One version per work
- **WHEN** a pinned work is pinned again to another module
- **THEN** the pin is refused with `work-pinned` and the original version is kept, even after a rollback.

#### Scenario: SC-7 Approved profile only
- **WHEN** routing names an unknown or unapproved profile
- **THEN** it is refused with `profile-unknown` or `profile-not-approved`.

#### Scenario: SC-7b Audited routing
- **WHEN** a route is accepted or refused
- **THEN** a `routed` audit row is written naming the profile that was selected or refused, so every routing
  decision is recorded with its profile.

### Requirement: Rollback preserves work state
Rollback SHALL restore the known-good version without resetting the work's checkpoint or admissions and without
repeating an already-applied external effect. Rollback SHALL require an operator approval and a checkpoint id, and
SHALL NOT depend on a fresh candidate receipt: a stale or withdrawn receipt refuses forward promotion, and the
ledger must still be able to restore the known-good version after that, otherwise a bad version is trapped live.

#### Scenario: SC-8 Rollback
- **WHEN** an active or rollout module is rolled back with an approval and a checkpoint id
- **THEN** the stage becomes `rolled-back`, the active version is the known-good version, the checkpoint is kept,
  the admission is unchanged, and the restore effect is delivered exactly once across a restart.

#### Scenario: SC-8b Refused rollback
- **WHEN** a rollback is refused (a missing approval, a missing checkpoint or a wrong stage)
- **THEN** the stage is unchanged and the audit row has `to: null`, because no stage changed.

#### Scenario: SC-8c Rollback after the receipt expired
- **WHEN** the candidate's receipt is stale or withdrawn and the operator asks to roll the version back
- **THEN** the rollback is accepted: the stage becomes `rolled-back`, the known-good version is restored and its
  restore effect is delivered exactly once.

### Requirement: Multiple promotion cycles
The incumbent state (version in use, checkpoint) SHALL be kept apart from the candidate decision, so a module
whose candidate was activated or rolled back can start a fresh promotion cycle.

#### Scenario: SC-10 Successive cycles
- **WHEN** a module's candidate is active or rolled back and a freshly evaluated version is submitted
- **THEN** the submit is accepted and the new version can be promoted, while a submission while a candidate is
  mid-flight (`shadow`/`rollout`) is refused with `promotion-in-flight`.

### Requirement: Durable effect order and idempotent apply
Effects SHALL drain in durable decision order, not wall-clock order, and a rollback SHALL fence a pending
activation it reverses so the stale activation can never be applied. Each decision SHALL own its own effect row,
so restoring the same known-good version again is a new effect and not a dropped duplicate. A drain SHALL claim a
row before applying it, so overlapping drains cannot apply one effect twice. The apply port SHALL be called at
least once with a stable `decisionId` that it uses as its idempotency key; `ModuleEffect.key` SHALL NOT be relied
on as an idempotency key.

#### Scenario: SC-11 Same-millisecond decisions
- **WHEN** an activation and the rollback that reverses it are both pending with the same timestamp
- **THEN** only the restore is applied, and the superseded activation is audited.

#### Scenario: SC-12 Lost acknowledgement
- **WHEN** the apply port commits its external change and the process stops before the ledger records `done`
- **THEN** the restart re-calls the port with the same `decisionId` and the port commits no second effect.

#### Scenario: SC-13 Overlapping drains
- **WHEN** a second drain starts while one effect is being applied
- **THEN** only one of them claims and applies that effect, and the other moves on.

#### Scenario: SC-14 Repeated restore
- **WHEN** a later cycle rolls back to the same known-good version again
- **THEN** a second effect is delivered under a new `decisionId`, not silently dropped.

### Requirement: Audit and crash safety
Every decision, refusals included, SHALL be audited, and a restart at any transition SHALL keep the decided
state and deliver a pending effect exactly once. An accepted `rollout`, `active` or `rolled-back` audit row SHALL
name the operator whose approval backed it, and a `routed` audit row SHALL name the profile it selected or refused.

#### Scenario: SC-9 Restart
- **WHEN** the ledger is closed and reopened after submit, shadow, rollout or active
- **THEN** the decided stage is intact and a pending effect is delivered once, a delivered one never again.

#### Scenario: SC-9b Audit attribution
- **WHEN** rollout, active and rollback are approved by operators and a profile is routed
- **THEN** each audit row names its approver (`approvedBy`) or its routed profile (`profile`), so the ledger can
  answer who approved a decision and which profile a work was routed to.
