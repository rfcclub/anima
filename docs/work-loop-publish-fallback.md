# Work loop publish fallback

A work session is supposed to call the `publish` tool itself. A session may commit the change without calling it.
After the session ends, the host checks the work tree and, when the checks below all pass, performs the publish
the model skipped. The source of this behaviour is `src/work/publish-fallback.ts`, wired up in
`src/work/consumer.ts` and assembled in `src/work/production.ts`.

## When it runs

The consumer invokes the fallback only when the session ended with stop cause `done` or `max_reached`, the
fallback is configured, the lease was not lost during the session, and the session's processes were proven
stopped.

The fallback then publishes only if every one of these holds:

- the working tree is clean (`git status --porcelain --untracked-files=all` is empty);
- `HEAD` is on the work branch (`refs/heads/<branch>`), not detached;
- the branch head is a commit SHA;
- for a **start-work**: no pull request already exists for the branch, and the branch has at least one commit
  ahead of the base ref;
- for a **revise**: the branch has a head different from the reviewed head (`work.prHead`).

A dirty tree is normally declined: uncommitted work is not the host's to guess at. If any check fails, nothing is
published and the skip reason is logged. An existing pull request is left to the normal flow, which collects the
evidence, instead of a second one being created.

Two stops are the exception to the clean-tree check, because they would otherwise end with the edits stranded in
the work tree and nothing pushed:

- a **start-work** at a limit stop that ends the work (`deadline` or `max_reached` with a spent agent budget);
- a **revise** that stopped `done` (rfcclub/anima#841). Its edits are uncommitted, so the pull request head is still
  the reviewed commit; handing them to the host publish commits and pushes them onto the open pull request, so the
  round does not finish as done with the review unanswered. When the host publish is not configured or refuses, the
  work blocks with `dirty tree at done` rather than the misleading `no verified pull request`; the round then counts
  as a stalled one, as any round without a new head does.

## What it does

It pushes the work branch, and for a start-work it also opens the pull request, titled from the issue and with a
body containing `Closes #<issue>`. It does not approve or merge anything: it only performs the mechanical publish
the model skipped, and the reviewer gate is unchanged.

## Safety limits

- The git reads on the author's tree run in the same sandbox as the author's own tools (`readTreeGit`).
- Every write waits for the pending lease heartbeat to be answered and then re-checks the lease and the work's
  current generation (`settledGuard`); a guard failure stops the publish.
- A lease lost after that last check and before the write lands cannot be seen from the client: the check and
  the remote write are not atomic.
