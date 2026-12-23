# Intent: Configure standalone runtime identities

## Problem
Standalone compatibility runtimes embed tenant IDs and environment variable names.

## Desired Outcome
Resolve each tenant and launcher setting from its roster continuity profile.

## Constraints
Preserve HTTP routes, admission policy, default paths, wire identity and env names when the existing values are configured. Keep existing package paths for cutover.

## Success Criteria
- Existing standalone runtime behavior remains covered by the HTTP, join, and remember test suites.
- Runtime settings use configured prefixes, and different prefixes do not share overrides.

## Intent Approval
Status: APPROVED

Approved by: Implementer under delegated refactor scope
Date: 2026-12-22
