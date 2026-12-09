# Intent: bound the cost of reserving substrate scopes

## Raw Request
A review of the legacy-path reservation change found that it activates a quadratic scan.

## Problem
While a reserved scope has no kept block, the assembler scans all remaining blocks for every candidate. The adapter can return a whole directory, and the token budget does not cap the number of candidates.

## Desired Outcome
The work to find reserved candidates grows linearly with the number of blocks.

## Scope
The reservation lookup in the default prompt assembler.

## Non-Goals
Changing which blocks are selected, the token budget, the ordering rules, the adapter, or deployment.

## Success Criteria
- Looking up reserved candidates for every position reads each block a bounded number of times.
- The lookup returns the same cheapest fitting cost as a direct scan.
- Existing assembler and projection tests pass unchanged.

## Intent Approval
Status: DRAFT
