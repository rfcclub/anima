# anima

[![CI](https://github.com/rfcclub/anima/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/rfcclub/anima/actions/workflows/ci.yml)
[![Security](https://github.com/rfcclub/anima/actions/workflows/security.yml/badge.svg?branch=master)](https://github.com/rfcclub/anima/actions/workflows/security.yml)

Colony agent runtime — run persistent, identity-grounded AI agents with full tool access.

## What is anima?

Anima is a runtime for hosting AI agents ("rooms") that:

- Load their identity from files (`AGENTS.md`, `SOUL.md`) at boot
- Persist session memory across restarts via SQLite
- Connect to Telegram for real-time interaction
- Route across multiple LLM providers per mode (chatting, programming, philosophy, etc.)
- Support fine-grained tool policies (read/write/bash per root path)
- Run an inter-agent event bus (Agora) for colony coordination
- Provide a Web UI ("Agent Town") for visual monitoring

The optional work control plane dispatches repository jobs through Colony Mesh
and reconciles GitHub PR and review evidence. It is separate from the room
runtime that provides identity, memory and session continuity. The
[documentation map](docs/README.md) links to current guides and design history.

## From issue to merge

<img src="docs/assets/issue-to-merge.svg" alt="Animated diagram of the optional work lane: an issue is reviewed and becomes a work order, an agent claims it, a pull request is published, another agent reviews it, and it merges once approved with green CI" width="100%">

## Quickstart

### Prerequisites

- **Bun version in `.bun-version`** — install that release from [Bun](https://bun.sh/docs/installation)
- A room directory with a `config.yaml` (see [Room Config Reference](docs/ROOM_CONFIG.md) for every field)

### Install

```bash
git clone <repo> ~/work/anima
cd ~/work/anima
bun install
```

### Create your first room

```bash
mkdir -p ~/.anima/rooms/myagent/mount
# Create config.yaml (see docs/ROOM_CONFIG.md for a complete example):
# set identity.name, identity.label, provider.type, provider.model
$EDITOR ~/.anima/rooms/myagent/config.yaml
```

### Start the server

```bash
ANIMA_ROOMS_DIR=~/.anima/rooms bun start
```

The server listens on port `3700` by default (override with `PORT`).

### Talk to your agent via CLI

```bash
bun cli talk myagent "Hello, who are you?"
```

### Start with the Web UI

```bash
ANIMA_UI_ENABLED=true bun start
```

## Docs

| Doc | Contents |
|-----|----------|
| [Reference](docs/REFERENCE.md) | CLI commands, room configuration, providers, environment variables, remote access, development and tests |
| [Architecture](docs/ARCHITECTURE.md) | System overview, subsystems, data flow |
| [Room Config Reference](docs/ROOM_CONFIG.md) | Every `config.yaml` field with types and examples |
| [Provider Setup](docs/PROVIDER_SETUP.md) | `providers.d/*.yaml` format, built-ins, env vars |
| [Agent Boot Sequence](docs/AGENTS.md) | Boot order, identity files, extraActions, snapshots |
| [Telegram Channel](docs/channels/TELEGRAM.md) | Bot setup, env vars, webhook vs polling, routing |
| [CLI Reference](docs/CLI_REFERENCE.md) | All CLI commands and flags |
| [Memory & Sessions](docs/MEMORY.md) | SQLite schema, compaction, branching, MEMORY.md |
| [Server Operations](docs/SERVER_OPS.md) | Running in production, process management, logs |
| [Agent Town UI](docs/AGENT_TOWN_UI.md) | Web UI setup and features |

## License

MIT. See `LICENSE`.

