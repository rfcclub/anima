# Intent: Memory backend capabilities
## Problem
Memory store routing and adapter defaults contain identity-specific names and paths.
## Desired Outcome
Select external memory backends and their settings from roster capabilities, allowing deployment with an operator-supplied roster.
## Scope
Graph and HTTP memory stores, their registry and existing consumers.
## Non-Goals
Changes to memory persistence, HTTP wire behavior, or live configuration.
## Success Criteria
- SC-1: Configured backend identifiers select existing adapter behavior, including room-specific script paths.
- SC-2: Incomplete or ambiguous explicit backend settings fail closed.
- SC-3: Target adapter source files pass the name-exclusion check.
## Intent Approval
Status: APPROVED

Approved by: Implementer under delegated refactor scope
Date: 2026-12-22
