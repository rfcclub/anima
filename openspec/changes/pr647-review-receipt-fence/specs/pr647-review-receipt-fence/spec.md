# Requirements

### Requirement: Review receipt fence
The reconciler SHALL atomically record and complete a review receipt only when the pending review and its work still match the verified operation.

#### Scenario: Replacement row during job lookup
- **WHEN** the pending review is superseded and replaced with a different target during the gateway lookup
- **THEN** the old job is not recorded and the replacement remains pending

#### Scenario: State cycle during job lookup
- **WHEN** the work changes state and returns to its previous visible state during the gateway lookup
- **THEN** the event-sequence fence leaves the pending entry uncompleted

#### Scenario: Payload changes during job lookup
- **WHEN** the pending payload changes during the gateway lookup while its target and binding stay the same
- **THEN** the old receipt is not recorded and the changed entry remains pending

#### Scenario: Stable review receipt
- **WHEN** the work, pending entry, target, binding, and assignment remain unchanged
- **THEN** the receipt and completion are committed together and the saved reviewer choices remain intact
