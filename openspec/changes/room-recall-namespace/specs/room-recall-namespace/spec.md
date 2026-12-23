## ADDED Requirements
### Requirement: Room attribution
Custom neural recall SHALL label converted neurons with the loaded room key.
#### Scenario: Separate rooms
- WHEN two rooms recall from the same script
- THEN each receives its own namespace regardless of query filters
#### Scenario: Explicit entries
- WHEN the script returns an entry array
- THEN original namespaces are preserved
