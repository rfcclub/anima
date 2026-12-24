# Intent: strip reasoning boundaries

## Problem
Four regressions in tenant reasoning removal (#1317, #1318, #1319, #1320) retain closed reasoning or alter the next line ending.

## Desired Outcome
Remove complete reasoning after CRLF and formatted speaker labels, including internal memory-shaped list lines. Preserve the CRLF boundary of truncated reasoning.

## Scope
The existing pure string filter and its regression tests.

## Non-Goals
Changes to authorization, transport, stored memory, or unrelated tag formats.

## Success Criteria
- All four reported inputs return their exact expected strings; existing prose, JSON, truncated-entry, and tenant authorization tests pass.

## Intent Approval
Status: APPROVED
Source: Approved bug issues #1317, #1318, #1319, #1320.
