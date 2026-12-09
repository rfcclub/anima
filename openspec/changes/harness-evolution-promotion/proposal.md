# Proposal: reviewed promotion, profile routing and rollback of validated modules

Add an offline promotion ledger (`src/evaluation/promotion.ts`) that moves a validated module candidate through
explicit stages — `candidate → shadow → rollout → active`, or `→ rolled-back` — on recorded operator decisions
only. The ledger reuses one SQLite store for the decision, the audit and the module apply effect (an outbox row
delivered exactly once), the same discipline the work lane uses for quarantine/recovery (#738). A work pins to
one module version; routing selects only among configured, approved provider/model profiles, and shared-account
admissions are monotonic (#740). Nothing here deploys a module or calls a provider; the apply port is a fake in
tests, so the whole rollout and rollback can be demonstrated offline.
