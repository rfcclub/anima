## ADDED Requirements

### Requirement: Pin the host-created commit
Host publication MUST use the exact commit created for the judged snapshot and retain existing branch policy.

#### Scenario: SC-1 Ref changed before inspection
- **WHEN** the host staging ref no longer identifies the commit the host created at the push boundary
- **THEN** publication is refused without invoking Git push.

#### Scenario: SC-2 Ref changed after inspection
- **WHEN** the staging ref changes after inspection but before Git executes
- **THEN** Git is given the verified host commit ID as its source, so the substituted ref is not published.

#### Scenario: SC-3 Compatibility and validation
- **WHEN** a host commit pin is malformed
- **THEN** the tool refuses it; valid revise and ordinary model-authored branch paths retain their behavior.
