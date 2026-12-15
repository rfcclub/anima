# Plan: a checkpointed work with an open pull request has a path forward

- [x] RED: `__tests__/work/checkpointed-revise.test.ts` covering one replacement per dead head, nothing while the job
      is live, a block when the replacement fails too, an unreadable job state, no request, no checkpoint and no caps.
- [x] Queue the replacement through the outbox under `revise-replace:` bound to the failed job, with the trusted-stop
      and clean-tree checks of `retry-revise` and the work lock, in `src/work/reconciler.ts`.
- [x] Dispatch the replacement outbox entry with its own full re-read before Mesh, and block the work on a second dead
      revision or spent caps, naming the head and the job.
- [x] Keep an operator recovery that awaits `work retry-revise` untouched.
- [x] GREEN: `bun test __tests__/work/checkpointed-revise.test.ts __tests__/work/reconciler.test.ts
      __tests__/work/open-pr-rearm.test.ts`.

## Acceptance criteria mapping
- SC-1 (one replacement, a second tick queues nothing): `one replacement revise job for the failed one`.
- SC-2 (nothing while the job is live): the `queues nothing while the revise job is …` cases.
- SC-3 (the replacement failing blocks the work, naming head and job): `blocks the work with a reason naming the head
  and the job when the replacement fails too` and `blocks the work when its retained caps leave no revise round`.
- SC-4 (an unreadable job state changes nothing): `an unreadable job state leaves the work unchanged`.
- SC-5 (no standing request queues nothing): `without a standing change request nothing is queued`.
