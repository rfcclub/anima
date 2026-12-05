# Design

A work whose observed open head moved must corroborate the candidate PR number and head through its branch lookup before updating durable state. If the read is unavailable or inconsistent, fail closed and retry on a later tick. The existing store compare-and-set still fences concurrent local changes.

For each normal dispatch fence, distinguish a changed durable work target or a closed PR, which makes an operation obsolete, from an inconsistent remote head while the durable target is unchanged, which defers it. Recheck before a replacement enqueue. No remote request is made atomic by these checks, and the fakes demonstrate possible sequences without claiming that live traffic produced them.

Tests use isolated work stores and fake network ports. Cover the observation and late-dispatch regressions, convergence, real head changes, and selected work/mesh tests. Record that the broader local run was stopped and is not a completed suite. Run typecheck, relevant builds, Orca verify, gate-plan and gate-code; retain any refusal or degraded result. Rollback is to revert this commit; no runtime is modified by these tests.
