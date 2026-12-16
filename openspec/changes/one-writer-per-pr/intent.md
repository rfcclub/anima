# One writer per pull request

## Problem
With the work-order lane active, two parts answered change requests on the same pull request: the work loop sent revise rounds, and the order queue held resolve-review orders. The loop's trees were not brought to the current head, so its rounds ended blocked on refused pushes, and two fixes for one review were written at the same time. An order's tree could also lag without notice, because a failed refresh from the remote is ignored.

## Desired outcome
While the order lane is active, only its orders revise a pull request, and an order starts work only on the pull request's current head.

## Success criteria
- With the order lane active, a change request starts no revise round. A round queued before the switch is not sent, a revise job already in the mesh queue runs no session, and neither blocks the work.
- An order whose tree does not contain the head read from the remote runs no session, spends no resolve-review round and is ordered again.
- Without the order lane the work loop behaves as before.

## Non-goals
- Bringing the work loop's existing trees up to date.
- Changing how many rounds a pull request gets, or which authors get orders.

Refs #983. Approved by the owner on 2026-12-14.
