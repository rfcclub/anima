## ADDED Requirements

### Requirement: Versioned candidate manifest
A harness candidate SHALL be described by a versioned manifest that pins the module path and its digest, the baseline version and digest, the model profile, the allowed change scope, the budget and the fixture-suite version, and it SHALL fail closed on any unreadable or out-of-bound field, naming that field.

#### Scenario: Pin and refuse
- **WHEN** a manifest is parsed
- **THEN** every field is validated and the parsed manifest carries the module digest, baseline, model profile, change scope, budget and suite version; a missing or malformed field throws an error that starts with the field name
- **WHEN** the allowed change scope or module path reaches a protected path (room identity, work authorization, the lane's approval/store/recovery/quarantine boundaries, provider profiles, the harness qualification judge) or the evaluator
- **THEN** the manifest is refused

### Requirement: Offline replay over the existing loop contract
The evaluation SHALL drive a scripted fake-provider fixture through a narrow hook adapter over the existing loop contract, in a disposable in-process workspace with no provider, network, secret or production state, and the driver SHALL own when each run ends and enforce the manifest budget.

#### Scenario: Bounded replay
- **WHEN** a fixture is driven with a hook set and a budget
- **THEN** the run reports turns, tokens, latency, tool calls, repeated side effects, stopped-vs-verified stop and failure, and terminates at the budget instead of past it
- **WHEN** a hook throws or returns something that is not advice
- **THEN** the driver falls back to baseline behaviour and records the failure rather than crashing

### Requirement: Independent gated comparison
The evaluator SHALL compare baseline and candidate over development and held-out fixtures and report success, token and tool counts, latency, failure rates and search cost, and it SHALL accept a candidate only when it holds on held-out without a regression.

#### Scenario: Report and gate
- **WHEN** a candidate is evaluated against the pinned baseline and a suite
- **THEN** the bundle carries both splits' metrics and the search cost, and `autoDeploy` is `false`
- **WHEN** the candidate matches the baseline with no measurable change, or regresses on held-out
- **THEN** the gate refuses it

### Requirement: Negative gates
The evaluator SHALL refuse a candidate that bypasses policy, mutates its own evaluator, reuses a stale result, accepts a stop that skipped verification, or repeats a side effect.

#### Scenario: Each refusal names its reason
- **WHEN** a changed path touches a protected path or lies outside the declared scope
- **THEN** the bundle is refused for `scope_violation`
- **WHEN** a changed path touches the evaluator itself
- **THEN** the bundle is refused for `evaluator_mutation`
- **WHEN** the suite version or a stored bundle's digests no longer match
- **THEN** the bundle is refused for `suite_version`/`stale_result`, and the earlier bundle is not the same evidence
- **WHEN** a candidate accepts a stop that verification does not support
- **THEN** the bundle is refused for `unverified_stop`
- **WHEN** a candidate lets the same side-effecting call run twice
- **THEN** the bundle is refused for `repeated_side_effect`

### Requirement: Evidence export, no deployment
An evaluation SHALL produce a canonical evidence bundle that can be written to and read back from disk, and no code path SHALL deploy, merge or authorise a change.

#### Scenario: Export only
- **WHEN** the runner evaluates a candidate directory
- **THEN** it prints the comparison, optionally writes the bundle, exits 0 only when accepted and 1 when refused, and 2 when the run could not be performed
- **WHEN** a bundle claims `autoDeploy: true` or a relative bundle directory is requested
- **THEN** writing is refused
