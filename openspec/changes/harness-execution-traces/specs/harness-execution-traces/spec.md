## ADDED Requirements

### Requirement: One versioned, bounded execution trace per work, session and attempt
The harness SHALL build a single execution trace from the instrumentation the work loop already records (work sessions, step markers, work events and stop records, cost-ledger usage), and SHALL NOT create a second telemetry pipeline or store anything unless a caller asks for a trace.

#### Scenario: Trace identity and ordering
- **WHEN** a trace is built for one work, session and attempt
- **THEN** it carries the trace schema version, work/session/attempt IDs, the harness identity (agent, provider, model, profile, runtime module and version), events sorted by sequence, usage (tokens, time, cost), the verifier receipt and the stop reason

#### Scenario: Restart and duplicate sequence
- **WHEN** events reach the builder out of order after a restart, or two events claim the same sequence
- **THEN** the trace is ordered by sequence, the first event of a duplicated sequence is kept, and the collision is reported as missing data rather than hidden

#### Scenario: Missing data is named, never invented
- **WHEN** the session ID, end time, usage or verifier receipt is absent
- **THEN** the field is null, the corresponding marker is listed in missing data, and no value is guessed

### Requirement: Redaction by default and bounded storage
The trace SHALL redact secrets, identity and private memory by default and SHALL bound both the number of events kept and the size of a single event's detail.

#### Scenario: Redact identifiers and secrets
- **WHEN** an event detail or a receipt detail carries a credential, an authorization header, an absolute home path, an email address or private memory text
- **THEN** the value is replaced by `[redacted]` and non-sensitive operational facts survive unchanged

#### Scenario: Free text is redacted too
- **WHEN** a credential-shaped value appears inside a free-text message
- **THEN** it is redacted by the existing secret scanner rather than only column names being masked

#### Scenario: Bounded events and detail
- **WHEN** a session produces more events than the trace limit, or one event's detail is oversized
- **THEN** the newest events are kept and the truncation is reported, and the oversized detail is capped while the event is kept

#### Scenario: Bounded sink
- **WHEN** traces are held in a bounded sink
- **THEN** it keeps at most a fixed number of traces per work (newest wins) and a fixed number of works, and it names the works it holds

### Requirement: Evidence-backed diagnostic classifier
A diagnostic classifier SHALL attribute a failed trace to exactly one of provider/quota, tool/policy, context overflow, loop, premature completion, runtime fault or unknown, SHALL cite evidence event references with a reason, SHALL report a confidence, and SHALL NOT blame the model by default.

#### Scenario: One fake-provider fixture per failure class
- **WHEN** a fake-provider trace for a failure class is classified
- **THEN** the class matches, the evidence references existing events with reasons, and the confidence is within 0..1

#### Scenario: Context overflow is distinct from quota
- **WHEN** the provider rejects a request for length
- **THEN** the class is context overflow, not provider/quota

#### Scenario: No evidence means unknown
- **WHEN** a failed trace carries no evidence for any class
- **THEN** the class is unknown, the confidence is 0, there is no hypothesis, and the reason says no evidence was found

### Requirement: Trajectory comparison and a machine-readable repair hypothesis
Passing and failing trajectories SHALL be comparable, and every non-unknown diagnosis SHALL carry a machine-readable repair hypothesis with a proposed module scope.

#### Scenario: Compare a passing and a failing trajectory
- **WHEN** two traces from the same harness are compared
- **THEN** the comparison reports the first divergent sequence, what the failing run lacked, and how the stop reason changed

#### Scenario: Different harnesses are not silently compared
- **WHEN** the two traces come from different harnesses
- **THEN** the comparison says so and reports no divergence

#### Scenario: Repair hypothesis
- **WHEN** a diagnosis is not unknown
- **THEN** it carries a proposed module scope and a proposed change, and it round-trips as JSON
