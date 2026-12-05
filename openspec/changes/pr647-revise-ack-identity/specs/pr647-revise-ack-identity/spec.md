## ADDED Requirements

### Requirement: Acknowledge only the matching revise job

A normal revise dispatch SHALL be recorded only after its pinned job identity and state are validated.

#### Scenario: A job for an earlier pull request is returned

- **WHEN** a reused producer/key returns a job targeting another pull request at the same head
- **THEN** no dispatch event is recorded for the current pull request, the returned ID stays pinned, and the outbox remains pending with a diagnostic (SC-1).

#### Scenario: A matching job is returned

- **WHEN** the job's producer, ID, type, target, work reference and state match the current operation
- **THEN** exactly one dispatch event is recorded and no extra job is submitted (SC-2).

#### Scenario: The job cannot temporarily be read

- **WHEN** enqueue succeeds but the following job lookup fails
- **THEN** the outbox stays pending with the returned ID, and a later successful lookup records one dispatch without another enqueue (SC-3).

#### Scenario: The job is inconsistent

- **WHEN** the returned job has an incorrect work reference or lacks required identity or state
- **THEN** the outbox remains pending and no dispatch event is recorded (SC-4).

#### Scenario: The outbox target changes during lookup

- **WHEN** the work or its pending outbox operation changes while the pinned job is read
- **THEN** the earlier lookup cannot record a dispatch or complete the replacement operation (SC-5).
