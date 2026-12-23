## ADDED Requirements
### Requirement: Configured backend selection
External memory adapter settings SHALL be selected from roster capabilities.
#### Scenario: Wire identifiers
- WHEN distinct backend settings are provided
- THEN their identifiers and paths are preserved.
#### Scenario: Invalid configuration
- WHEN explicit configuration is missing, incomplete, reserved or ambiguous
- THEN selection fails.
#### Scenario: Existing graph backend
- WHEN a room selects the configured graph backend
- THEN the registry constructs the graph adapter.
#### Scenario: Source name exclusion
- WHEN the source name exclusion check runs
- THEN the changed adapter files require no allowlist entry.
