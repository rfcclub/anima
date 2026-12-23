## ADDED Requirements
### Requirement: Configured runtime settings
Each runtime SHALL select the settings for its own profile.
#### Scenario: Runtime prefixes
- WHEN distinct runtime prefixes are configured
- THEN an override for one does not apply to the other.
#### Scenario: Existing admission
- WHEN a caller joins a standalone runtime through the existing HTTP contract
- THEN its admission and continuity behavior remains compatible.
