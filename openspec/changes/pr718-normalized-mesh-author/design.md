# Design

## Approach
Normalize the one eligible Mesh worker and each claim worker to lower case when comparing with the configured author in `settleUnrunnableRevision`, as `rearmJobState` already does. Reject malformed identities and retain the job ID, target, claim-state and active-claim fences.

## Tests and limitations
Create failing cases for eligible and claim case differences, plus a safety case for active claims. Check separately that a moved PR head resets stalled-round accounting for both review states. Run the work and Mesh tests, build, typecheck, and the Orca checks.
