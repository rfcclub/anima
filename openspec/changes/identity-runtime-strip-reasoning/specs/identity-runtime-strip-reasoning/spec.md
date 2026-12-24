# Reasoning blocks in tenant output

## ADDED Requirements

### Requirement: Tenant output carries no reasoning blocks
The runtime MUST remove reasoning blocks from the compiled prompt, recall results and direct recall results, and MUST NOT remove other content.

#### Scenario: A stored block is removed
- WHEN a block starts at a line start, after a role label or at the start of a JSON string
- THEN it is removed and the text around it stays, and JSON stays valid.

#### Scenario: A block was cut off
- WHEN a block has no closing tag
- THEN removal stops at the next list entry, heading or speaker. A closed block is also never matched across a list entry, so a cut block cannot take later entries with it.

#### Scenario: A tag mentioned in prose
- WHEN a tag name appears inside a sentence
- THEN the text is unchanged.
