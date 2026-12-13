## ADDED Requirements

### Requirement: Bounded reservation lookup
The assembler SHALL find the cheapest fitting block of a reserved scope without rescanning the remaining blocks for each candidate.

#### Scenario: Large input
- **WHEN** The cheapest reserved candidate is looked up at every position of a 2000-block input
- **THEN** The number of block reads is bounded by a constant multiple of blocks times reserved scopes

#### Scenario: Same result as a direct scan
- **WHEN** Randomized blocks, costs and budgets are indexed
- **THEN** Every lookup equals the cheapest fitting cost found by a direct scan
