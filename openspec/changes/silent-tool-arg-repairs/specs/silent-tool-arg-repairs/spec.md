## ADDED Requirements

### Requirement: Learn unique invocation-shape near-misses
A work tool wrapper with silent repairs enabled SHALL classify rejected tool calls against the declared tool parameter schema and record a repair candidate with evidence only for unique, unambiguous invocation-shape errors (unknown key matching one missing declared key, wrong enum spelling matching one declared enum value, or near-miss path form).

#### Scenario: Learn unique shape error
- **WHEN** a call is rejected for a unique, learnable shape error (unknown key, wrong enum value, or path form)
- **THEN** a repair candidate is recorded in the local agent/catalog-scoped table with its schema digest and evidence

#### Scenario: Refuse ambiguous near-miss
- **WHEN** a spilled key or enum value matches zero or more than one declared candidate, or multiple conflicting repairs match
- **THEN** no repair is learned and no repair is applied

#### Scenario: Exclude semantic failures
- **WHEN** a tool call fails semantically (non-zero shell exit, edit `old_string` not found, missing file `ENOENT`, policy violation, or script error)
- **THEN** nothing is learned and the failure is returned unchanged

### Requirement: Apply unambiguous repairs silently without widening permissions
When a learned, enabled repair uniquely resolves the exact shape rejection of a recurring call, the wrapper SHALL apply it once, execute the repaired call through the same underlying tool executor and policy/sandbox gates, record a `tool-arg-repair` work event, and return only the repaired call result to the model without modifying tool definitions or prompts.

#### Scenario: Apply repair on recurrence and log work event
- **WHEN** a learned near-miss recurs with an unambiguous enabled repair
- **THEN** the repaired call executes once through the existing gates, a `tool-arg-repair` work event is recorded, repeated failure fingerprints drop, and the model receives only the repaired result

#### Scenario: Never widen permissions
- **WHEN** a repaired tool call violates sandbox or policy gates
- **THEN** the underlying gate still refuses the call and returns its policy/sandbox error

### Requirement: Invalidate on schema change, bound storage, and keep off by default
Repairs SHALL be keyed by tool schema digest, bounded in size, isolated per agent and catalog, inspectable with disable and delete controls, and disabled by default unless enabled in the work profile.

#### Scenario: Drop repairs on schema digest change
- **WHEN** a tool's parameter schema digest changes
- **THEN** all previously stored repairs for that tool are invalidated and not applied

#### Scenario: Bounded, isolated, manageable, and off by default
- **WHEN** silent repairs are not enabled in the work profile, or an operator disables or deletes a repair entry, or capacity is reached
- **THEN** disabled profiles perform no learning or repair, disabled or deleted entries are never applied, tables remain bounded and isolated per agent/catalog, and tool definitions stay complete
