## ADDED Requirements
### Requirement: Continuity routing
Each configured identity SHALL select its declared capability.
#### Scenario: Platform precedence
- WHEN both platform keys are configured
- THEN the primary key wins and the fallback remains supported
#### Scenario: Tenant lookup
- WHEN a room uses an unknown key
- THEN no special capability is granted
#### Scenario: Configured profiles
- WHEN a roster specifies distinct valid continuity tenant ids
- THEN those ids select the corresponding capability, and missing or conflicting profiles are rejected
