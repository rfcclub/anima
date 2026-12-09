# Intent: normalized revision author identity

Status: DRAFT

## Problem
Revision settlement compares the returned worker identity using case-sensitive equality while the job store normalizes addresses and the existing re-arm check uses case-insensitive comparison.

## Desired outcome
Match the eligible author and claim worker using the same case normalization as re-arm, while retaining all other identity checks and active-claim refusal.

## Scope and constraints
Only the reviewed local code and tests. No live data, service, deployment, push, or approval record.
