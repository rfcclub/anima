## ADDED Requirements

### Requirement: One slot, one session
The worker pool SHALL never assign one slot to two sessions at the same time, and SHALL refuse a
reservation for a full pool without consuming a session or changing the waiting work's reservation state.

#### Scenario: Every concurrently reserved session receives a distinct slot
- **WHEN** a pool with spare capacity reserves for several sessions at once
- **THEN** every session receives a distinct slot and the pool's snapshot shows one holder per slot

#### Scenario: Reserving the same session twice spends one slot
- **WHEN** a session that already holds a slot reserves again
- **THEN** it receives the same slot and the pool has spent exactly one slot on it

#### Scenario: A full pool refuses without side effects
- **WHEN** a pool with no free or quarantine-free slot is asked to reserve for a waiting session
- **THEN** the answer is `full`, the snapshot is unchanged, the waiting session has no reservation, and
  the first freed slot serves exactly that waiting session

### Requirement: No slot reused without proven cessation
The worker pool SHALL reuse a slot only after positive proof that the previous session stopped, including
across a host restart.

#### Scenario: An unproven stop quarantines the slot
- **WHEN** a session is released with unproven cessation
- **THEN** its slot is quarantined with the recorded reason and a full pool keeps refusing new sessions

#### Scenario: A slot is reused only after positive cessation proof
- **WHEN** a quarantined session's cessation is later confirmed
- **THEN** its slot becomes available, while a release attempt by a session that holds no slot is refused

#### Scenario: A restart quarantines every occupied slot
- **WHEN** a pool is restored from a snapshot that still lists occupied slots
- **THEN** each of those slots is quarantined rather than handed to a new session

#### Scenario: A real host process snapshot still refuses the dead slot
- **WHEN** a separate bun process writes a snapshot and exits without reporting one session's cessation
- **THEN** the restored pool serves only the other slot and still refuses the dead session's slot

### Requirement: Fresh per-session home
A resumed session SHALL receive a fresh per-session HOME and SHALL NOT inherit a prior readiness marker
or credential.

#### Scenario: A resumed session gets a new HOME with no marker or credential
- **WHEN** a session is started again through the container runner after a proven cessation
- **THEN** it runs with a different HOME that holds no prior readiness marker or credential, and the
  previous HOME is removed

### Requirement: Inputs are checked
The worker pool SHALL reject an invalid capacity, session id or restored snapshot before any state exists.

#### Scenario: Invalid capacity, session ids and snapshots are refused
- **WHEN** the pool is constructed or called with malformed input, or a snapshot assigns one slot twice
- **THEN** construction or the call throws and no slot is assigned
