# Intent: Room-scoped custom recall
## Problem
Custom recall labels all neural envelopes with one fixed identity.
## Desired Outcome
Use the room key supplied by the loader. Preserve entry arrays and session fallback.
## Scope
Custom adapter and loader construction only.
## Intent Approval
Status: APPROVED

Approved by: Implementer under delegated refactor scope
Date: 2026-12-22

## Success Criteria
- Separate rooms retain their own namespaces on neural recall.
- Explicit entries retain their original namespaces.
