## ADDED Requirements

### Requirement: Route revise session limits to host publish
A proven, fenced revise session on a pull request MUST not enter the start-work checkpoint continuation path. Existing host-publish guards remain authoritative.

#### Scenario: SC-1 Dirty revise deadline
- **WHEN** a revise session with a trusted dirty stop reaches its deadline and a checkpoint dependency is configured
- **THEN** start-work checkpoint calls = 0 and host-publish calls = 1.

#### Scenario: SC-2 Dirty revise iteration limit
- **WHEN** a revise session with a trusted dirty stop reaches its iteration limit and a checkpoint dependency is configured
- **THEN** start-work checkpoint calls = 0 and host-publish calls = 1.

#### Scenario: SC-3 Dirty start-work limit
- **WHEN** an eligible start-work session has a trusted dirty limit stop
- **THEN** the checkpoint is recorded and the work continues = true.
