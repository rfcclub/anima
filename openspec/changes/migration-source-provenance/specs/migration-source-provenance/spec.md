## ADDED Requirements

### Requirement: Preserve explicitly provided provenance
When a source neuron matches an active destination row with a NULL source, migration SHALL write its explicit nonempty source to that same row and count the write in sourcesBackfilled.

#### Scenario: Matching row has no source
- **WHEN** apply finds a matching active row with a NULL source
- **THEN** it records the explicit source, leaves the content and row count unchanged, and reports one source backfilled

#### Scenario: Repeated migration and dry run
- **WHEN** the same migration runs again, or runs without apply
- **THEN** it writes no source and reports zero sourcesBackfilled

#### Scenario: Source or destination provenance is not eligible
- **WHEN** source provenance is NULL or empty, or the destination source is non-NULL
- **THEN** migration does not invent or overwrite provenance

#### Scenario: Provenance appears before retirement
- **WHEN** a source is added after the initial copy and is visible in the fenced final snapshot
- **THEN** apply records it on the matching eligible row before retirement, and includes the write in sourcesBackfilled

#### Scenario: The backend maintains update timestamps
- **WHEN** source is backfilled on a row protected by the backend's update-timestamp trigger
- **THEN** its original updated_at is preserved, and later ordinary writes still run that trigger

#### Scenario: An existing source belongs to a different destination row
- **WHEN** the explicit Hindsight fact source is already associated with a different destination row
- **THEN** no second mapping is written, the conflict is reported, and retirement is refused while it remains unresolved

#### Scenario: A backfill fails during trigger handling
- **WHEN** the destination rejects a backfill
- **THEN** the backfill and any temporary trigger changes roll back together

#### Scenario: Source records disagree about a Hindsight key
- **WHEN** the same Hindsight key is attached to distinct source contents
- **THEN** apply is refused before writing, and retirement leaves the source intact
