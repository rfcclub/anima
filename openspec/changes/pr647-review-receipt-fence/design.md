# Design

## Approach
Capture the work snapshot and its latest event sequence before the gateway lookup. Track the complete expected outbox payload through this dispatch's own binding and assignment updates. In one immediate SQLite transaction, re-read the work and the pending review entry. Check work state, generation, author, approval digest, target, sequence, and the entire expected payload. Only then record the review job and assignment and complete that entry. A mismatch defers; it does not complete a replacement row. This cannot make a remote GitHub or Mesh read atomic with the local database.

## Tests and limitations
Add deterministic gateway-lookup interleavings for a superseded/replaced row, a work state cycle, and a changed payload with the same target and binding. Prove the first two fail at the reviewed base and the third fails against the initial fence; all pass afterward. Exercise a failed enqueue and retry to verify its skipped reviewers survive unchanged. Run the related work and Mesh tests, build, typecheck, and the Orca checks. Legacy dispatch rows without a known producer and job binding remain deferred for investigation.
