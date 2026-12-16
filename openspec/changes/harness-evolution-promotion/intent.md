# Intent: reviewed promotion, profile routing and rollback of validated modules

## Raw Request
Harness evolution: reviewed promotion, profile routing and rollback of validated modules (rfcclub/anima#775).

## Problem
An offline-evaluated module candidate has no explicit path from "validated" to "in use". Without one, the only
options are an automatic self-deployment (no operator in the loop) or a manual, unaudited swap that can join a
work half-way, route to an unapproved provider profile, or lose the checkpoint it was running on.

## Desired Outcome
A validated candidate is promoted in explicit stages — shadow/dry run → approved limited rollout → active, or
rolled back — on recorded operator decisions only. A stale or absent receipt, or one not bound to the candidate
and the policy, refuses promotion. A work is pinned to one module version and routed only to a compatible,
approved provider profile; its shared-account admission is never refunded by a rollback. Rollback restores the
known-good version without resetting identity, checkpoints or work budgets. Every decision, refusal included, is
audited. The whole rollout and rollback can be demonstrated offline against a fake provider.

## Scope
An offline promotion ledger over SQLite, reusing the work lane's store/transaction and quarantine/recovery
discipline (#738) rather than a parallel state machine. Routing selects among configured provider/model profiles
and preserves shared-account admission (#740). No live provider call is made.

## Non-Goals
Changing the trust root or tool permissions; deploying a real module; a live rollout; changing how a candidate is
evaluated offline; multi-host coordination.

## Constraints
No automatic self-deployment. A work never changes module version mid-work. Rollback preserves checkpoints and
does not repeat an applied external effect. Decisions are auditable and a restart cannot lose or repeat one.

## Success Criteria
- Crash/restart at every transition keeps the decided state and delivers a pending effect exactly once.
- A stale or absent receipt refuses promotion at submit and at every later transition.
- A work is pinned to one version; routing refuses an unapproved or unknown profile.
- Rollback restores the known-good version and keeps the work's checkpoint and admission.
- Every decision, refusal included, has an audit row.

## Intent Approval
Status: DRAFT
