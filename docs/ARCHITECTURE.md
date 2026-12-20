# ANIMA Architecture

## System Overview

ANIMA is a multi-agent runtime that hosts persistent AI agents, each with independent identity, memory, and tool access. It runs as a Bun HTTP server with an optional Web UI.

## Architecture Layers

The room runtime provides identity, memory and session continuity. An optional
work control plane coordinates repository work over GitHub and Colony Mesh.
A room conversation is not a work order, and dispatch is not execution or
review evidence.

- **Interfaces:** CLI, HTTP, UI and channel adapters route interactions to rooms.
- **Runtime:** Room configuration, identity loading, session execution, tool
  policy and provider routing determine what runs and under which constraints.
- **Persistence and recall:** [Session storage](MEMORY.md) uses SQLite for turn
  history and compaction. JSONL is used in some event and transcript paths, not
  as the sole memory store. Recall adapters and backends are separate from
  session persistence.
- **Optional work control plane:** The Mesh pipeline discovers and dispatches
  repository jobs. The work store persists lifecycle, session and outbox state;
  the reconciler uses GitHub PR and review evidence to advance or hold work.
  Colony Mesh carries jobs to workers; GitHub supplies repository evidence.

## Module Map

This is a map of responsibilities, not a complete directory listing.

| Area | Source areas under src/ | Responsibility |
| --- | --- | --- |
| Interfaces | cli.ts, server.ts, api, channels, ui, web-chat | Entry points and user-facing transports |
| Room execution | config, agents, session, providers, tools, security | Configuration, execution, routing and tool policy |
| Identity and continuity | identity, identity-runtime, substrate, continuity | Identity, durable home and session continuity |
| Memory and reflection | memory, dream, narrative | Session memory, recall, reflection and narrative |
| Coordination | agora, mesh-a2a, meeting, garden | Events, inter-agent communication and Garden integration |
| Repository work | work, mesh-jobs, review-loop | Durable work state, dispatch and review automation |

See the [documentation map](README.md) for current guides and design context.

## Data Flow

### CLI Query Flow

```
bun cli talk bruno "hello"
  → CLI parses args (src/cli.ts)
  → AgentLoader loads room config + mounts substrate (src/agents/loader.ts)
  → ModeRouter resolves provider chain (src/providers/router.ts)
  → AgentSession builds system prompt, enforces mode (src/agents/session.ts)
  → Provider.query() sends to LLM (src/providers/anthropic.ts or gemini.ts)
  → Response logged to JSONL store (src/memory/jsonl-store.ts)
  → Response streamed to terminal
```

### Server Query Flow

```
GET /status
  → handleRequest() (src/server.ts)
  → listRoomNames() scans rooms/ directory
  → readAgentStatus() reads config.yaml per room
  → Returns JSON with all agent statuses
```

### Meeting Flow

```
bun cli meet bruno eli --turns=3
  → CLI creates MeetingRoom (src/meeting/room.ts)
  → For each turn:
    → Writes A2A message to rooms/_meeting/<topic>/<date>.md
    → Each agent reads, responds via provider
    → Transcript written back
  → Meeting file is git-trackable
```

## Configuration

Each agent room has a `config.yaml`:

```yaml
identity:
  name: bruno
  label: Bruno

provider:
  type: claude        # claude | gemini | qwen | codex | router
  model: claude-sonnet-4-6  # optional override
  modeMap:            # optional per-task-mode routing
    programming:
      - claude@claude-sonnet-4-6

policy:
  allowedRoots:
    - /home/user/papers
  readOnlyRoots:
    - /home/user/substrate
  allowedTools:       # for auto mode
    - read
    - grep
  deniedPatterns:
    - rm -rf

session:
  defaultMode: plan   # plan | edit | auto
  autoModeOptIn: false
  compactThreshold: 60000

boot:
  soul: SOUL.md       # canonical identity file
  additional:
    - PREFACE.md
```

## Rooms Directory

```
rooms/
├── _meeting/           # Meeting transcripts (git-tracked)
│   └── <topic>/
│       └── <date>.md
├── bruno/
│   ├── config.yaml
│   ├── mount/          # symlink → agent substrate
│   └── sessions/
│       └── 2026-05-17.jsonl
├── cleo/
├── eli/
├── sam/
├── milo/
├── lena/
└── ivan/
```
