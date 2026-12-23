# Intent: Configure the shared-memory plugin
## Problem
The plugin embeds a default identity, database path and registration labels. Its tool factories pass the legacy state callback in the store argument.
## Desired Outcome
Keep existing labels and resolve only initialized session stores through the current tool API.
## Success Criteria
- Preserve configured database overrides and default session routing.
- Reject missing stores without using another session.
## Intent Approval
Status: APPROVED

Approved by: Implementer under delegated refactor scope
Date: 2026-12-22
