# Intent: agent-identity-key-lifecycle

Source issue: `rfcclub/anima#770` (P1 enhancement, approved intent).

## Problem

Agent identity and its cryptographic credentials are conflated today: there is no durable record that separates a stable agent ID from the keys that sign for it, so a key replacement has no defined effect on SOUL, memory, relations or work history, and there is no rule that a recovery from a compromised key needs authorization independent of the compromised key itself.

## Desired Outcome

A durable, auditable lifecycle model for agent identity keys: stable identity across key rotation, versioned keys with purpose/algorithm/validity/state/trust anchor, atomic transitions with audit events and idempotent recovery after interruption, compromise recovery that requires an independent trusted authorization, and a strict separation between verifying historical evidence and authorizing current work.

## Non-Goals

- Provisioning or storing private key material (it stays in operator secret storage; the store holds public halves only).
- Wiring signed identities into identity-runtime join, Agora or Colony Mesh (separate cross-repo intents; this slice defines the contract and the store they can adopt).
- An HTTP surface, CLI or background timers beyond an explicit `retireDueKeys` call.
- Automatic trust-root manipulation by an agent or an LLM.

## Constraints

Bun/TypeScript; tests first with synthetic agents and synthetic Ed25519 keys only (no real credentials); fail closed when the trust state is unavailable; no secrets in logs, model context or exported metadata.

## Intent Approval

Status: APPROVED
Approved by: owner (rfcclub/anima#770)
Date: 2026-12-08
