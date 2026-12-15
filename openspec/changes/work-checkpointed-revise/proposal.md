# Proposal: a checkpointed work with an open pull request has a path forward

Extend the reconciler's observation of a work with a recorded pull request to the `checkpointed` state: when a
configured reviewer still asks for changes on the recorded head and the revision job for it can no longer run, the
reconciler queues one replacement revise job through the outbox under a key bound to the failed job, and blocks the
work with a reason naming the head and the job when that replacement cannot run either. Nothing changes for
`in-review`, `revising` or `blocked` works; moved heads and merged or closed pull requests stay with #647.
