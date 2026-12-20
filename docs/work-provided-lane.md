# Work lane kinds: the provided lane

A work belongs to one lane kind, recorded on the work and named in its events:

- `anima` — the work runs as a session ANIMA starts and controls, on a provider profile. This is what every work did
  before the lane existed, so a work without a lane value is an `anima` work.
- `provided` — an external agent joins as a mesh job claimer, runs the session with its own tokens, and holds only the
  host's narrow broker capability. It never holds a GitHub credential.

The source of this behaviour is `src/work/lane.ts`, the lane column and the provided-session operations in
`src/work/store.ts`, and the provided branch of the claim handler in `src/work/consumer.ts`.

## Status on this host

The lane is disabled groundwork (anima #741): the claim handler, store, caps, broker capability, checkpoint and
handoff rules are implemented and tested, but this host wires no provided transport (`providedSession`,
`providedCapability`, `providedCheckpoint`) and issue dispatch routes new work to the in-process author pool only. A
configured `providedClaimers` list therefore logs that provided works will not run here. Enabling the lane is a
transport and dispatch change on top of these rules.

## Allowing provided agents

Provided claimers are an explicit operator list in the work block of `mesh-jobs.json`:

```json
{
  "work": {
    "enabled": true,
    "author": "…",
    "providedClaimers": ["…"],
    "providedCaps": { "checkpointEveryMs": 600000, "maxSilentMs": 1800000, "maxSessionsPerWork": 6 }
  }
}
```

An entry names a configured worker by its **logical agent name** — the `agent` field of that entry in `workers`, such as
`jade` — because that is the identity a mesh claim carries and the one the claim check compares against. A mesh ID
(`jade-anima-1@mac`) or a GitHub login (`jade-gotako[bot]`) is a different identity: the host refuses such an entry when
it reads the config instead of storing a rule that could never match a claimant. The worker list and the allow-list
share one validator (`AGENT_NAME` in `src/mesh-jobs/config.ts`), so an accepted entry is always one the claim check can
match.

Each entry must be a listed worker and may not be an author or a reviewer: one agent has one lane kind. A work is
claimed only by a claimer of its own lane kind — an `anima` claimer releases a `provided` work and the reverse — so a
work is never half-run by both lanes.

## What a provided session gets

Nothing but a capability for the existing broker allow-list: `push` (its work branch), `pr.open`,
`pr.update-body`, `comment`. The capability is fenced by the claim id and the work's current generation, exactly as
an in-process session's is, so a session that lost the work cannot publish. Merge, review approval, labelling, issue
edits, force pushes and unknown operations are refused by the broker without reaching the writer. The host still
commits and pushes: the agent edits the host's tree through the narrow surface the host exposes (`providedSession`
in `src/work/consumer.ts`), so there is one writer and the credentials stay on the host.

## Checkpoints

A provided session must checkpoint with a short handoff note (done, next step, blockers, commands run). The cadence
is `checkpointEveryMs`. The agent names no commit: the host commits and pushes the work branch through
`providedCheckpoint`, then proves the branch on the remote is at that commit, and only then records the checkpoint —
head and note — as a `provided-checkpoint` event. A checkpoint the host cannot prove is not acknowledged and the
earlier accepted checkpoint stands, so no work is ever handed on at a head the host cannot open. The last accepted
checkpoint of a work — not of one session — is the only state the next claimer inherits: a checkpoint's `seq` counts
within its session, so the work-wide order is the order the checkpoints were recorded, which keeps a later session's
first checkpoint newer than an earlier session's second one.

If the session stops without a further checkpoint — a lease that expired, or an agent that went away — the host treats
the last checkpoint as its end state: the work returns to the queue at that head with that note attached
(`provided-handoff`) and the next claimer, of the work's lane, continues from it. Work done after the last checkpoint
is lost by design. `checkpointEveryMs` is the cadence the agent is asked to keep (advisory); the host enforces only
`maxSilentMs`, which bounds that loss.

## Stopping

A provided agent hands the work back explicitly with a stop cause and a final note:

- `done` — the work is finished. The host still collects pull-request evidence itself; only that moves a work to
  review.
- `out_of_budget` — the agent's tokens are nearly gone. The work returns to the queue at its last checkpoint.
- `blocked` — the agent cannot proceed. The work is blocked with its note as the reason.

A session that records no sign of life for `maxSilentMs` is ended by the host and handed back at its last checkpoint,
as an `out_of_budget` stop is. The host stops waiting on its own clock (`providedStopGraceMs`, 10s by default) after it
aborts a session, so a driver that never settles — a disconnected transport, a harness that lost the session — cannot
hold the work: the session is closed and the work returns to the queue at the last accepted checkpoint.
`maxSessionsPerWork` bounds how many provided sessions one work may have before it is blocked. A restart that finds an
open provided session ends it the same way and charges nothing to the in-process counters.

## Caps

A provided session never counts against the in-process caps: it spends neither the work's wall time nor its session
allowance, and never counts against `maxConcurrentWorks`. Its own bounds are `checkpointEveryMs`, `maxSilentMs` and
`maxSessionsPerWork`.

## A host without the provided seam

A host that has no provided-session runner releases a provided job instead of failing it, so the work waits for a host
that can run it rather than ending. Absent `providedClaimers`, no work is ever a `provided` work and every work
behaves as it did before this lane existed.
