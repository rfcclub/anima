# Spec: a checkpointed work with an open pull request has a path forward

## ADDED Requirements

### Requirement: One replacement revision per dead head
When a `checkpointed` work has an open pull request whose head equals the recorded head, a configured reviewer's
change request still stands on that head, and no revise job for that work and head is queued, claimed or running, the
reconciler SHALL queue exactly one replacement revise job through the outbox, under an idempotency key bound to the
failed job. A second tick on the same head SHALL queue nothing more.

#### Scenario: A dead revision gets one replacement
- **WHEN** a `checkpointed` work's revise job for the recorded head ended without a session and a change request still stands
- **THEN** exactly one replacement revise job is dispatched, and a further tick queues nothing

#### Scenario: A live revision is not replaced
- **WHEN** the revise job for the head is still queued, claimed or running
- **THEN** nothing is queued

#### Scenario: No standing request, nothing queued
- **WHEN** no configured reviewer holds a change request on the recorded head
- **THEN** nothing is queued

### Requirement: A second dead revision blocks the work for a person
When the replacement revision also ends without a session, or the work's retained caps leave no session, the work
SHALL move to `blocked` with a reason naming the head and the job, so the existing operator recovery applies.

#### Scenario: The replacement fails too
- **WHEN** the replacement revision ends without a session
- **THEN** the work is blocked with a reason naming the recorded head and that job

### Requirement: Uncertainty changes nothing
A job state that cannot be read SHALL change nothing: no replacement is queued and the work keeps its state. The
trusted-stop and clean-tree checks of `retry-revise` apply, and nothing is queued while the work lock is held or a
session of the work is running.

#### Scenario: An unreadable job state
- **WHEN** the prior job's state cannot be read
- **THEN** the work keeps its state and nothing is queued
