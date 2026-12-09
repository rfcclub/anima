## ADDED Requirements

### Requirement: Receipt-bound promotion
A candidate SHALL be promotable only with an independent evaluation receipt whose digest covers its fields and
that is bound to the candidate's module, version and the promotion policy, and that is no older than the
policy's limit. The receipt SHALL be re-judged at every later transition, not only at submit.

#### Scenario: SC-1 Absent receipt
- **WHEN** a candidate is submitted with no receipt
- **THEN** the submit is refused with `receipt-missing` and no promotion row exists.

#### Scenario: SC-2 Stale receipt at a later transition
- **WHEN** a receipt is fresh at submit and stale when the operator asks for rollout
- **THEN** the rollout is refused with `receipt-stale` and the stage stays `shadow`.

#### Scenario: SC-3 Unbound receipt
- **WHEN** the receipt names another version, another policy digest, `passed: false`, or a digest that does not cover its fields
- **THEN** the submit is refused with `receipt-binding` or `receipt-unverified`.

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

### Requirement: Rollback preserves work state
Rollback SHALL restore the known-good version without resetting the work's checkpoint or admissions and without
repeating an already-applied external effect.

#### Scenario: SC-8 Rollback
- **WHEN** an active or rollout module is rolled back with an approval and a checkpoint id
- **THEN** the stage becomes `rolled-back`, the active version is the known-good version, the checkpoint is kept,
  the admission is unchanged, and the restore effect is delivered exactly once across a restart.

### Requirement: Audit and crash safety
Every decision, refusals included, SHALL be audited, and a restart at any transition SHALL keep the decided
state and deliver a pending effect exactly once.

#### Scenario: SC-9 Restart
- **WHEN** the ledger is closed and reopened after submit, shadow, rollout or active
- **THEN** the decided stage is intact and a pending effect is delivered once, a delivered one never again.
