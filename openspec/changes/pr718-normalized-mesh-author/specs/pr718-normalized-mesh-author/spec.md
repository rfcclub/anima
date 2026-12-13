# Requirements

### Requirement: Normalized revision author identity
The reconciler SHALL match Mesh author identities without case sensitivity while retaining all other identity checks and the active-claim refusal.

#### Scenario: Equivalent eligible identity casing
- **WHEN** the prior revision is terminal and its eligible author differs only in case from the configured Mesh author
- **THEN** the work can leave revising after all other identity checks pass

#### Scenario: Equivalent claim identity casing
- **WHEN** the prior revision is terminal and its failed-claim author differs only in case from the configured Mesh author
- **THEN** the work can leave revising after all other identity checks pass

#### Scenario: Active claim
- **WHEN** a prior revision has an active claim by that author
- **THEN** the work stays in revising regardless of case
