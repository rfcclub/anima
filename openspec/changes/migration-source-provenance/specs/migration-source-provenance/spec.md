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
