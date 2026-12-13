# Spec: work-rearm-refusal-dedupe

## ADDED Requirements

### Requirement: A refused re-arm is reported once per work, head and reason
The reconciler SHALL append a `re-arm-refused` event only when the work has no earlier `re-arm-refused` event with
the same pull request head and the same refusal reason, on both paths that record a refusal: the re-arm of a blocked
work with a standing change request and the lift of a block only a spent per-work allowance wrote.

#### Scenario: An unchanged refusal is not repeated
- **WHEN** two or more consecutive reconciler ticks refuse the same work on the same head for the same reason
- **THEN** exactly one `re-arm-refused` event exists for the work

#### Scenario: A head change is new information
- **WHEN** the pull request head moves and the recovery check refuses again
- **THEN** a further `re-arm-refused` event is appended with the new head

#### Scenario: A reason change is new information
- **WHEN** the same head now fails the recovery check for a different reason
- **THEN** a further `re-arm-refused` event is appended with the new reason

### Requirement: Ignored build artifacts count as an untracked tree for recovery
The recovery tree check SHALL refuse a work tree that holds any untracked path, ignored by Git or not, because the
stop record establishes the contents of tracked and committed paths only. The decision is stated here so that
relaxing it later is a deliberate change.

#### Scenario: An ignored artifact still blocks recovery
- **WHEN** the work tree holds only ignored host output, such as a build cache file or a temporary test directory
- **THEN** the recovery check refuses the tree as untracked
