# Memory & Session Storage

Anima persists session memory in SQLite. Each agent maintains a turn history that survives restarts, and old context is automatically compacted when it grows too large.

## Session Database

**Default location:** `~/.anima/anima-sessions.db`

Override with `ANIMA_SESSIONS_DB` environment variable.

All agents share this database unless `memory.type: custom` is set.

## Schema

### `sessions` table

```sql
CREATE TABLE sessions (
  id      TEXT PRIMARY KEY,    -- UUID
  agent   TEXT NOT NULL,       -- agent name (e.g. "bruno")
  channel TEXT NOT NULL,       -- channel (e.g. "telegram", "cli")
  started TEXT NOT NULL,       -- ISO timestamp
  ended   TEXT,                -- ISO timestamp, NULL if active
  active_branch_id INTEGER     -- current context branch (see Branching)
);
```

### `turns` table

```sql
CREATE TABLE turns (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK(role IN ('user','assistant')),
  content    TEXT NOT NULL,
  ts         TEXT NOT NULL,    -- ISO timestamp
  deleted    INTEGER DEFAULT 0,-- soft delete flag
  branch_id  INTEGER REFERENCES branches(id)
);
```

### `branches` table

```sql
CREATE TABLE branches (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  parent_branch_id  INTEGER REFERENCES branches(id),
  fork_from_turn_id INTEGER REFERENCES turns(id),
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(session_id, name)
);
```

## Compaction

When the accumulated context exceeds `session.compactThreshold` tokens (default: 60,000), the Compactor summarises older turns into a single `compact` assistant turn.

**What it preserves:** durable user intent, decisions, unresolved tasks, constraints, key facts.

**What it discards:** verbatim turn-by-turn content.

The summary turn is injected at the top of the context so recent turns still receive full detail while older history is condensed.

Configure the threshold in room config:

```yaml
session:
  compactThreshold: 60000   # tokens; lower = more frequent compaction
```

## Retention and expiry

Memory has an operation, not just features: `bun scripts/memory-retention.ts` applies the
retention policy and is a dry run unless given `--apply`. It sweeps every session database and
every per-agent `memory.db` under `ANIMA_HOME` (default `~/.anima`), so run it from a cron/timer
beside `rotate-sessions.ts`, not from the server process.

| Rule | Default | Override |
|------|---------|----------|
| Purge soft-deleted turns older than `deletedTurnDays` | 30 days | `ANIMA_MEMORY_DELETED_TURN_DAYS` |
| Expire neurons not updated for `neuronDays` | 180 days | `ANIMA_MEMORY_NEURON_DAYS` |

A soft-deleted turn is already invisible to every read path, so purging it changes nothing a
reader can see; it only stops the table growing. A turn still referenced by a shared utterance or
by a branch fork point is kept, and a purged turn's narrative choices go with it.

The clock starts at the tombstone (`turns.deleted_at`), not at the turn's creation (`ts`). Every
soft-delete path — compaction, branch deletion, windowed deletion — records `deleted_at`, so a turn
written a year ago and compacted today still has the full 30 days to be recovered. Rows tombstoned
before `deleted_at` existed are backfilled with the migration time and therefore also wait out a
full grace period; a row whose tombstone date is unknown is never purged until it is set.

Expiring a neuron deletes its synapses and its embedding through the existing foreign keys.

`--apply` is the only mode that writes. Without it the script opens every database read-only (no
WAL switch, no schema creation, no migration) and reports the same candidate counts the apply path
would remove, using the same predicates. One busy or unreadable database does not stop the sweep:
each store is attempted, every failure is listed in `failures`, and the process exits nonzero when
any store failed.

## What may leave the machine

Neurons in the `identity`, `private` and `heartwood` scopes are never sent to an embedding
provider. That decision lives in one place (`src/memory/embedding-policy.ts`), and it is the same
set that cartridges cannot write and retention never expires: content an agent cannot rebuild is
also content that cannot be re-derived once disclosed. Every other scope may be embedded.

A stored row is classified by one resolver, `effectiveScope` in
`src/memory/embedding-policy.ts`, so every path — `recall`, `diagnose`, `exportAll`, `listAll` and
the retention sweep — reads the same scope for the same row. It reads `metadata.scope`, then the
`scope` column, then the legacy `type` column, and a locked marker wins wherever it sits, so a
restored legacy record with `scope IS NULL` and `metadata.scope = "private"` is treated as locked
and never exported or counted as the `fact` its `type` names. A row whose metadata cannot be
parsed is unclassified: it is held (never disclosed, never expired) and reported as `unknown`
rather than silently as its `type`. `updateNeuron` decides the hold from the row as stored, before
it writes, and leaves an unreadable blob byte-for-byte, so an update cannot erase the hold and
re-embed content that was never disclosed.

An update also cannot *clear* a hold. Caller metadata is merged over the stored blob, but a stored
locked marker (`metadata.scope` / `metadata._scope`, and the same values in the `scope` and `type`
columns) is preserved: an update may tighten a scope, never loosen one, and gains no egress. For a
row whose metadata is unreadable the caller's metadata is dropped entirely and the blob kept
byte-for-byte — the row has to be classified before it can be described. So
`updateNeuron(id, "revised", { scope: "fact" })` on a stored private row leaves the row private,
and the next `updateNeuron(id, "revised again")` embeds nothing.

Write-time is not enough on its own: `purgeDisallowedEmbeddings` removes embeddings already stored
for a held scope, so a row embedded by an older build or by a caller that bypassed the check does
not stay behind.

**Scope of this guard — what it does not cover.** It covers neuron *writes* (`remember`,
`addNeuron`, `addNeuronRecord`, `updateNeuron`) and the retention sweep that removes embeddings
already stored. It does not wrap the remote helpers themselves: `search()` sends a caller-supplied
query, and `generateEmbedding`/`generateEmbeddings` embed whatever they are handed. A caller that
pipes stored neuron content into those helpers bypasses the policy — resolve the row with
`isHeldScope` first, or do not send it. It also does not classify a caller-supplied *query*: a
query has no stored row, so `mayLeaveMachine` decides it and an unknown scope is allowed.

**When this guard is not enough — stop and ask.** The policy is a write-time and sweep-time check,
not a sandbox. Do not treat a green retention run as proof that nothing confidential left the
machine. Escalate instead of widening the check when any of these holds:

- content reached a remote provider through an unguarded path (`search`, `generateEmbeddings`, a
  custom adapter, an export handed to a third party);
- a row carries a confidentiality marker this resolver does not know (a new scope name, a new
  metadata key, a non-string marker) — classify it, then decide whether it joins `NO_EGRESS_SCOPES`;
- a store cannot be read, so its rows were never classified: the sweep reports a failure and stays
  incomplete, and that store's content must be treated as unclassified until it is.

## Context Branching

Branches allow forking a session's context at a specific turn — useful for exploring alternatives or isolating experimental work without losing the main thread.

- Every session starts on the default branch (`main`)
- `branches` records the fork point (`fork_from_turn_id`) and parent (`parent_branch_id`)
- Turns are associated with their branch via `branch_id`
- Switching branches loads only turns for that branch + the chain of parent branches up to the fork point

Branches are created and switched via the session API or CLI session commands.

## Memory Types

Configured via `memory.type` in room config:

| Type | Description |
|------|-------------|
| `shared` (default) | All agents share `~/.anima/anima-sessions.db` |
| `module` | Agent uses its own DB at `mount/anima-session.db` |
| `custom` | Specify a custom adapter via `memory.customAdapter` |

```yaml
memory:
  type: module    # agent-private database in mount/
```

## Additional Session Context

Files loaded into context at boot alongside the gene/soul:

```yaml
memory:
  additionalSessionContext:
    - ~/substrate/myagent/CONTEXT_SNAPSHOT.md
    - label: "Long-term memory"
      path: mount/MEMORY.md
```

These files do not affect the SQLite store — they are injected as read-only context at boot.

## Snapshots

Snapshots are session-end summaries written to disk to bridge continuity across stateless LLM sessions.

**Write at session end:**
```bash
# ~/.claude/snapshots/<name>.snapshot  (Claude Code)
# ~/.openclaw/snapshots/<name>.snapshot (OpenClaw)
# ~/.anima/snapshots/<name>.snapshot   (anima server)
```

Content format (free text, typically ~50 lines):
- Who the agent is (1–2 sentences)
- What was done this session
- What is open or pending
- State: one sentence on where things stand

**Load at next session start:** if the snapshot file exists, it is injected into the boot context before the first user turn.

The snapshot path is runtime-scoped so concurrent runtimes (Claude Code + OpenClaw) do not overwrite each other.

## MEMORY.md

A curated long-term notes file maintained by the agent inside `mount/MEMORY.md`. Unlike the SQLite turn store (which is automatic), MEMORY.md is written by the agent when it wants to preserve something across compaction.

Add it to `sessionContext` to load it at boot:

```yaml
boot:
  sessionContext:
    - MEMORY.md
```

The agent can update it via the Write tool during sessions. This is the primary mechanism for durable, human-readable long-term memory.

## Continuity ledger (Phase B)

`src/memory/continuity-ledger.ts` is the canonical, durable record of continuity
signals, backed by `continuity-envelope.ts` for versioned shape validation. It is
deliberately separate from the memory store hierarchy: `AnimaEntityStore` stays
the durable local memory and Hindsight stays a supplementary recall backend, so
neither can silently become the authority for identity.

Current, already-implemented guarantees (all covered by
`__tests__/memory/continuity-ledger.test.ts`):

- A canonical record and its outbound delivery work commit in one transaction.
- A retried event returns the existing record; a changed source version is a new
  record; a reused idempotency key with different content is kept as a second
  event under a derived record key and gets its own backend document id.
- `origin` is an explicit envelope field (`native` | `hindsight-import`) that the
  importer decides, never inferred from a source name. Native records get
  delivery work; imports get none, so an import cannot echo back out. Native
  records whose source kind merely starts with `hindsight` are not swallowed, and
  true imports with another name are not re-exported.
- Delivery has `pending` / `delivered` / `failed` states, retries reuse the same
  stable document id, and the backend id and version are recorded. An
  acknowledgement for an unknown outbox id throws instead of silently updating
  no rows.
- `supersede()` is explicit, validated and replay-safe: it refuses self
  supersession, cross-identity or cross-subject replacement, and a second
  supersession of an already-superseded record. The write decides whether a
  replay has already applied; a row merely sitting at the audit key is not taken
  as proof a decision ran. The audit row has its own `supersession` kind with
  `derived` epistemic status, so bookkeeping is never counted as verified
  evidence, and it inherits the narrower of the two visibilities so it can never
  publish a `self` record's key to a wider audience. It carries both parents and
  no subject, so it never surfaces as current advice.
- `currentForSubject()` excludes superseded and expired records;
  `history()` still returns them for authorized historical queries, and
  `conflicts()` reports unresolved disagreement instead of picking a winner.
- Every read names an identity and a visibility allowlist; there is no
  read-everything mode, and an explicit empty allowlist returns nothing rather
  than widening to every visibility. That includes the single-record lookups
  (`recordByKey()`, `delivery()`). `self` and `trusted` stay inside the owning
  identity (no `trusted` admission list exists yet); `shared` is readable by any
  identity whose allowlist grants `shared`.
- `visibility` and `scope` are disjoint vocabularies. A visibility (`self`,
  `trusted`, `shared`) says who may read a record; a memory scope (`private`,
  `heartwood`, ...) says what the record is. Nothing is named `"private"` in
  both, so a storage scope can never be mistaken for an access permission.

Not yet wired: runtime capture hooks, delivery workers, wake/expand context and
background consolidation. Those are separate phases; this ledger only provides
the storage and transaction boundary they will use.
