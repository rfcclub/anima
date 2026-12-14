## Why
Revision settlement compares the returned worker identity using case-sensitive equality while the job store normalizes addresses and the existing re-arm check uses case-insensitive comparison.

## What changes
Match the eligible author and claim worker using the same case normalization as re-arm, while retaining all other identity checks and active-claim refusal.
