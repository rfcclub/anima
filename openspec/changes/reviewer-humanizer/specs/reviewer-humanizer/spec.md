## ADDED Requirements

### Requirement: Reviewer prompts carry a compact writing standard

Both reviewer prompt builders MUST include the same short writing standard distilled from the humanizer skill, once per prompt.

#### Scenario: Both reviewer prompts include the standard once
- **WHEN** `buildReviewMessage` or `buildIntentReviewMessage` builds a prompt
- **THEN** the prompt contains the writing standard block exactly once

#### Scenario: The standard covers the strongest tells
- **WHEN** the writing standard block is rendered into a reviewer prompt
- **THEN** it asks the reviewer to write plainly for one reader, keep only sentences that add a fact, avoid not-X-but-Y contrasts, one-line closers, staged openers, deep-sounding sayings, arguing with no one, forced triads, inflated praise, sales language and filler, say what is wrong and where, and never let style change the verdict or remove a finding

#### Scenario: The standard stays small and single-sourced
- **WHEN** the writing standard is defined in source
- **THEN** it is one exported constant used by both builders, its source, version and licence are recorded beside the constant, and the block stays under 600 characters

### Requirement: Existing review contract remains authoritative

The writing standard MUST NOT alter the existing reviewer contract.

#### Scenario: Review format limits remain present
- **WHEN** `buildReviewMessage` builds a prompt
- **THEN** the existing English-only rule, `Reviewer:` marker, exact verdict line, word limit, quote-the-diff rule, SEVERE-only inline-comment rule and exactly-one-tool-call rule remain present and unchanged

#### Scenario: Intent review rules remain present
- **WHEN** `buildIntentReviewMessage` builds a prompt
- **THEN** the existing readiness rules, approval-only action and short English comment requirements remain present and unchanged
