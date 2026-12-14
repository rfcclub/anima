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

#### Scenario: A blank value is absent, whatever the field
- **WHEN** the session ID or the end time is an empty or whitespace-only string
- **THEN** the field is null and its gap marker is listed, exactly as for an absent value, because a blank string is not a recorded fact

#### Scenario: A recorded pull request is not a verifier receipt
- **WHEN** a pull request was recorded for the work but no observation binds it to the requested session and revision
- **THEN** the pointer is carried as pull-request metadata, the verifier receipt is null, and a verifier-receipt gap is named

#### Scenario: A closed tool step is not a successful action
- **WHEN** the store shows a tool step that was begun and whose marker was closed, with no tool result recorded
- **THEN** the tool event has an unknown outcome, says no result was recorded, and the count of unknown tool outcomes is reported

#### Scenario: A step with no work session is reported, never dropped
- **WHEN** a tool step carries no work-session identifier and so cannot be tied to the requested session
- **THEN** it is not attributed to the session, and the count of unattributed steps is reported as missing data

#### Scenario: A step owned by another session is reported, never dropped
- **WHEN** a tool step names a different work session of the same work, so it belongs to that session and not this one
- **THEN** it is not attributed to this trace, and the count of steps owned by another session is reported as missing data, because a concurrently recorded action must not make this trace look complete

### Requirement: Redaction by default and bounded storage
The trace SHALL redact secrets, identity and private memory by default and SHALL bound both the number of events kept and the size of a single event's detail.

#### Scenario: Redact identifiers and secrets
- **WHEN** an event detail or a receipt detail carries a credential, an authorization header, an absolute home path, an email address or private memory text
- **THEN** the value is replaced by `[redacted]` and non-sensitive operational facts survive unchanged

#### Scenario: An operational field is not erased by a sensitive word in its name
- **WHEN** a detail key names an operational fact but contains a content noun, such as `memoryBackend`, `transcriptPath` or `identityVersion`
- **THEN** its value survives as an operational fact, while a key that names the content itself (`memory`, `agentIdentity`) is still `[redacted]`

#### Scenario: Free text is redacted too
- **WHEN** a credential-shaped value appears inside a free-text message
- **THEN** it is redacted by the existing secret scanner rather than only column names being masked

#### Scenario: Bounded events and detail
- **WHEN** a session produces more events than the trace limit, or one event's detail is oversized
- **THEN** the newest events are kept and the truncation is reported, and the oversized detail is capped while the event is kept

#### Scenario: The diagnostics list is bounded too
- **WHEN** a long history produces more diagnostics (duplicates, truncations, unknown outcomes) than the diagnostics limit
- **THEN** the kept markers plus one omitted-diagnostics summary fall within the limit, so the serialized trace stays small in total

#### Scenario: An invalid limit falls back to the default
- **WHEN** a caller passes a zero, negative, non-finite or NaN limit
- **THEN** the default bound applies instead of switching the bound off

#### Scenario: The detail bound is honoured, not merely reported
- **WHEN** a detail does not fit the detail bound, including a bound smaller than the truncation marker
- **THEN** the row written is inside the resolved bound the trace reports, so the marker row itself is never over the limit

#### Scenario: A verifier receipt detail is bounded
- **WHEN** a verifier receipt detail is oversized
- **THEN** it is capped by the same detail limit as an event detail

#### Scenario: Private data is redacted in every field
- **WHEN** a private value appears in a free-form field outside an event detail (an event kind, a stop reason, a harness label, an id, a timestamp) or in a detail key
- **THEN** it is redacted there too, and operational counters such as inputTokens are not treated as credentials

#### Scenario: Bounded sink
- **WHEN** traces are held in a bounded sink
- **THEN** it keeps at most a fixed number of traces per work (newest wins) and a fixed number of works, and it names the works it holds

#### Scenario: An invalid sink bound falls back to the default
- **WHEN** a sink is given a bound that is not a finite positive integer (`NaN`, `Infinity`, `0` or a fraction)
- **THEN** it falls back to the default bound rather than passing the value through, so eviction can never be switched off

### Requirement: Evidence-backed diagnostic classifier
A diagnostic classifier SHALL attribute a failed trace to exactly one of provider/quota, tool/policy, context overflow, loop, premature completion, runtime fault or unknown, SHALL cite evidence event references with a reason, SHALL report a confidence, and SHALL NOT blame the model by default.

#### Scenario: One fake-provider fixture per failure class
- **WHEN** a fake-provider trace for a failure class is classified
- **THEN** the class matches, the evidence references existing events with reasons, and the confidence is within 0..1

#### Scenario: Context overflow is distinct from quota
- **WHEN** the provider rejects a request for length
- **THEN** the class is context overflow, not provider/quota

#### Scenario: A quota stop cites the stop evidence, not a successful call
- **WHEN** the session recorded a quota stop but no provider error names a quota, and an earlier provider call succeeded
- **THEN** the diagnosis cites the session-stop event and not the successful provider call

#### Scenario: The runtime-fault matcher is anchored
- **WHEN** an ordinary provider message merely contains the word "worker"
- **THEN** it is not classified as a runtime fault

#### Scenario: Only a failed provider call can name a runtime fault
- **WHEN** a provider call succeeded and its message happens to start with an anchored fault word
- **THEN** the outcome guard stops it being classified as a runtime fault, while the same message on a failed call still is one

#### Scenario: No evidence means unknown
- **WHEN** a failed trace carries no evidence for any class
- **THEN** the class is unknown, the confidence is 0, there is no hypothesis, and the reason says no evidence was found

#### Scenario: An unverified receipt is no receipt
- **WHEN** a trace carries a receipt the builder recorded as unverified because it does not name this session, and the run repeated a tool call or stopped as done
- **THEN** the receipt is treated as absent and the class is loop or premature completion, not unknown

### Requirement: Trajectory comparison and a machine-readable repair hypothesis
Passing and failing trajectories SHALL be comparable, and every non-unknown diagnosis SHALL carry a machine-readable repair hypothesis with a proposed module scope.

#### Scenario: Compare a passing and a failing trajectory
- **WHEN** two traces from the same harness are compared
- **THEN** the comparison reports the first divergent sequence, what the failing run lacked, and how the stop reason changed

#### Scenario: Different harnesses are not silently compared
- **WHEN** the two traces come from different harnesses
- **THEN** the comparison says so and reports no divergence

#### Scenario: A run that continues past the other is a divergence too
- **WHEN** the two runs agree over a shared prefix but one run has further events
- **THEN** the first extra sequence is reported as the divergence, with the absent side null, rather than being ignored

#### Scenario: Harness identity does not depend on property order
- **WHEN** two traces carry the same harness identity with properties inserted in a different order
- **THEN** they are still compared as the same harness

#### Scenario: Repair hypothesis
- **WHEN** a diagnosis is not unknown
- **THEN** it carries a proposed module scope and a proposed change, and it round-trips as JSON
