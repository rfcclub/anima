## MODIFIED Requirements

### Requirement: Reasoning block boundaries
The filter MUST remove recognized reasoning while preserving adjacent content.

#### Scenario: CRLF after tag whitespace
- WHEN a closed reasoning block starts with a space followed by CRLF
- THEN the output equals "Assistant: \r\nanswer".

#### Scenario: List line inside closed reasoning
- WHEN a complete reasoning block contains a memory-shaped list line
- THEN the output equals "Assistant: \nanswer".

#### Scenario: Formatted speaker labels
- WHEN a block follows a lowercase or bold speaker label
- THEN the output equals the original label and the answer without the reasoning.

#### Scenario: Truncated CRLF boundary
- WHEN a truncated block precedes a CRLF heading
- THEN the output equals "Assistant: \r\n## Kept".

#### Scenario: Lowercase role-like reasoning text
- WHEN an inline closed block contains a lowercase role-like line
- THEN the output equals the surrounding reply without the reasoning.
