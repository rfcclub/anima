# Intent: two-lane-order-queue

## Raw Request

The owner asked for two separate lanes over the pull-based order queue: the work lane always takes work orders, and the review lane always takes review orders; review work must become a proper, standard order instead of an ad-hoc mechanism, and open implement orders must not sit untouched.

## Problem

The pull-based order queue (`src/work/order-queue.ts`) is the intended single place that says what work is pending, but it only covers part of the job, and the part it covers can starve:

1. **Review orders do not exist in practice.** `WorkOrderKind` lists `"review"`, but no code path creates a review order (`order-scanner.ts` creates only `implement` and `resolve-review`). Reviews instead run as jobs of type `review` on the colony-mesh job queue (`src/mesh-jobs/pipeline.ts`, `consumer.ts`), a separate mechanism with its own slots, leases and exclusions. Two parallel mechanisms mean there is no single view of pending review work and no single place to reason about lane health.
2. **Lanes are not defined by what they consume.** `pullAndClaim(agent)` picks the next open order of any kind, assigned-to-the-agent first, then by priority and age. An agent with a backlog of `resolve-review` orders therefore never reaches unassigned `implement` orders, and nothing says that a review worker must not take implementation work or the other way round.
3. **Unassigned implement orders can wait indefinitely.** Because assigned orders always win and only the roster of authors drives the worker, unassigned `implement` orders sit open while their would-be authors are busy with their own `resolve-review` orders.

## Desired Outcome

- Two named lanes. The **work lane** pulls only work orders (`implement`, `resolve-review`). The **review lane** pulls only review orders (`review`). Neither lane can claim the other's kind.
- A review of a pull request head is a first-class **review order** in the same queue: it can be listed, claimed, completed, handed off, dropped and counted with the same commands as other orders, and queue statistics report each lane separately.
- A free work-lane worker takes an unassigned `implement` order within a bounded time, even when other work-lane workers have `resolve-review` backlogs.
- Existing review behavior is preserved: reviews are for the current head, a reviewer never reviews its own pull request, a head can need more than one independent review, and a stale head is not reviewed.

## Users / Actors

- The owner, who needs one answer to "what is waiting, per lane".
- Work-lane workers (authors) and review-lane workers (reviewers).
- The order scanner and the mesh review-dispatch path that exist today.

## Current Context

- `src/work/order-queue.ts`: `WorkOrderKind`, `pullAndClaim`, claim/complete/handoff/drop.
- `src/work/order-scanner.ts`: periodic scan that creates `implement` and `resolve-review` orders.
- `src/work/order-runner.ts`, `src/work/production.ts`: the worker tick (`runNextWorkOrder`, `createProductionOrderWorker`).
- `src/work/order-cli.ts`: `anima work orders list|pull|claim|complete|handoff|drop|stats`.
- `src/mesh-jobs/pipeline.ts`, `consumer.ts`, `client.ts`: review jobs (`type: "review"`, `slots`, `eligible`, `excluded`, lease, idempotency key per repo, PR and head).

## Proposed Direction

Not binding; the spec and design phases decide. Candidate direction: give `pullAndClaim` (and the worker tick) a lane or kind filter; have the scanner create `review` orders per pull-request head (idempotent on repo, number and head) and let the review lane consume them; either reuse the existing mesh job semantics (slots, lease, exclusions) behind the review order or migrate them into the order model, and keep the old path working until the new one is proven.

## Scope

- Lane definition and enforcement for order pulls and the worker tick.
- Review orders created and consumed through the order queue, with per-lane `list` and `stats`.
- A rule that lets a free work-lane worker take unassigned `implement` orders.
- A migration path from the mesh review jobs that does not lose or double reviews.

## Non-Goals

- Changing who is allowed to approve or merge, or the severity rules for findings.
- Changing review content, prompts or models.
- Adding new order kinds beyond the ones listed.
- Changing GitHub-side behavior (labels, assignees, auto-merge).

## Constraints

- Bun and TypeScript; tests first; fail closed (an order is never claimed by the wrong lane when the filter is missing or malformed).
- No behavior change for open orders that exist at deploy time; no order is lost or duplicated by the migration.
- No secrets, host names or private paths in code, tests, logs or evidence.

## Success Criteria

- A claim request for lane A can never return an order of lane B (property test over all kinds).
- With free work-lane workers and open unassigned `implement` orders, an order is claimed within one worker tick interval even when other workers hold `resolve-review` backlogs (test with a fake clock).
- For one pull-request head there is exactly one set of review orders however many times the scanner runs; a force-push creates orders for the new head and retires those of the old head.
- A reviewer never receives a review order for a pull request it authored.
- `anima work orders stats` reports counts per lane and per kind.
- Existing order-queue, scanner and mesh review tests still pass.

## Risks

- Double reviews or missed reviews during the migration from mesh jobs.
  - Mitigation: idempotency key per repo, number and head; run both paths side by side behind a flag and compare before switching.
- A multi-slot review does not fit a single-claim order.
  - Mitigation: model the slots explicitly (one order per slot or a slot count) in the design phase.

## Ambiguities

### Blocking

- Does a review order replace the mesh `review` job, or does it wrap it (the order is the durable record, the mesh job is the transport)?

### Non-Blocking

- Which agents belong to which lane today: assume the current roster is the work lane and the current reviewers are the review lane until the owner says otherwise.
- Priority between lanes does not apply: lanes are independent.

## Assumptions

- The mesh job queue stays available as a transport; this change standardizes the order model, not the transport.

## Spec Seeds

- WHEN a worker of lane L pulls THEN it receives only orders whose kind belongs to L.
- WHEN the scanner sees an open, non-draft pull request head without review orders THEN it creates the review orders idempotently.
- WHEN a pull request head changes THEN open review orders for the old head are dropped and new ones are created.
- WHEN an unassigned implement order is open and a work-lane worker has no assigned order THEN the worker claims it on its next tick.
- WHEN stats are requested THEN counts are grouped by lane and kind.

## Intent Approval

Status: APPROVED
Approved by: owner (rfcclub/anima#935)
Date: 2026-12-13
