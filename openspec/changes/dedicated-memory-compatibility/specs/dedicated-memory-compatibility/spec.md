## ADDED Requirements

### Requirement: Constrained backend writes

#### Scenario: Insert an imported record
- **WHEN** an imported record is written to the constrained backend
- **THEN** its abstraction level is supported by the backend.

#### Scenario: Apply and replay a migration
- **WHEN** migration writes to a backend with the supported memory and abstraction checks
- **THEN** valid records are written, replay adds no records, and integrity is preserved.

#### Scenario: Validate abstraction updates
- **WHEN** an update specifies an unsupported abstraction level
- **THEN** the update is rejected without changing the record.

#### Scenario: Reject non-string abstraction updates
- **WHEN** an update explicitly supplies a non-string abstraction
- **THEN** the update is rejected without changing the record.

### Requirement: Bank-qualified synchronization

#### Scenario: Prefer qualified keys
- **WHEN** a qualified and an older unqualified key identify the same fact
- **THEN** lookup returns the selected bank's qualified record.

#### Scenario: Recognize existing records
- **WHEN** the destination contains a source key qualified by the selected bank
- **THEN** synchronization recognizes the fact and does not insert it again.

#### Scenario: Separate qualified banks
- **WHEN** two banks have a fact with the same identifier
- **THEN** each qualified source key is distinct and one bank does not satisfy the other.

#### Scenario: Preserve legacy keys
- **WHEN** the destination contains an unqualified source key from the older format
- **THEN** the matching identifier remains recognized to avoid duplicate writes.

#### Scenario: Separate delimiter-bearing pairs
- **WHEN** bank and fact identifiers contain delimiters in different positions
- **THEN** each new key identifies its own pair and replay does not add a duplicate.

#### Scenario: Refuse legacy remainders with delimiters
- **WHEN** an existing legacy source matches the selected bank prefix and has a colon in its remaining identifier
- **THEN** synchronization fails without adding a record.

#### Scenario: Replay legacy keys for banks with delimiters
- **WHEN** a legacy source has a selected bank containing colons and a colon-free identifier
- **THEN** synchronization recognizes it on repeated runs without adding a duplicate.
