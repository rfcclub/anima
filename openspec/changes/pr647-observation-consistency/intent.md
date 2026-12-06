# Intent: Preserve a review head when observations disagree

## Problem

A fallback publication can be verified through a branch lookup, then a pull-request lookup can return an older head. The reconciler may replace the newly verified head and dispatch a review for the older commit. A conflicting read during dispatch can also mark the current durable operation as superseded.

This is reproduced with deliberately inconsistent API fakes; it is not a claim that the live API serves this sequence.

## Desired Outcome

Defer when two observations do not establish the same head, retaining current work and its pending dispatch until observations agree. Continue reconciling a genuine later head change once it is corroborated.

## Scope

- Work reconciliation and durable review or revise dispatch on an open pull request.
- Focused synthetic tests for mismatched reads, later convergence, and preserved outbox state.

## Non-Goals

- Guaranteeing atomic reads across separate remote requests or changing remote APIs.
- Changing the settlement rules for closed or merged pull requests.
- Touching live work records, services or credentials during testing.

## Success Criteria

- A mismatched simulated branch and pull-request head cannot replace a recorded current head or dispatch its review.
- An inconsistent dispatch-time head read leaves the current outbox entry pending.
- When both reads converge, the correct review is dispatched once; independently corroborated later head changes still reconcile.
- Current tests, typecheck and applicable gate results are reported without changing their meaning.

## Risks

An additional lookup can delay a head change while the service is unavailable. Deferring preserves the existing operation rather than guessing which observation is current.

## Intent Approval

Status: DRAFT

Approved by:
Date:
