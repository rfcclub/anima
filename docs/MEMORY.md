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

Expiring a neuron deletes its synapses and its embedding through the existing foreign keys.

## What may leave the machine

Neurons in the `identity`, `private` and `heartwood` scopes are never sent to an embedding
provider. That decision lives in one place (`src/memory/embedding-policy.ts`,
`mayLeaveMachine`) instead of at each call site, and it is the same set that cartridges cannot
write and retention never expires: content an agent cannot rebuild is also content that cannot be
re-derived once disclosed. Every other scope, and rows written before scoping existed, may be
embedded.

Write-time is not enough on its own: `purgeDisallowedEmbeddings` removes embeddings already stored
for a locked scope, so a row embedded by an older build or by a caller that bypassed the check does
not stay behind.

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
