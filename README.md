# anima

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

### Tool and endpoint notes

`anima_list_all` is an alias of `anima_memory_list`; both return `{entries, count}` and accept the same scope, limit and offset. The unimplemented `anima_sleep` and `context_expand` tools are omitted from discovery; existing calls return an explicit error.

Core `GET /cost` redirects local loopback requests to `/cost` at `ANIMA_UI_PORT` (default `3000`) only when `ANIMA_UI_ENABLED=true` and that port is valid. Disabled UI, invalid ports and public/proxy request URLs return an explicit `503 cost_ui_unavailable`; use the Web UI origin directly, including when it runs separately. The core cost JSON API remains available. This configuration check is not a live UI-health probe.

Unused-code candidates are reported by `bunx knip@6.43.0 --reporter json` using `knip.json`; a report is evidence for review, not permission to delete files.

### Start with the Web UI

```bash
ANIMA_UI_ENABLED=true bun start
```

## Development setup

Use Bun 1.4.4 (pinned in `.bun-version`). This version includes the upstream [extra-stdio descriptor ownership fix](https://github.com/oven-sh/bun/pull/33828); Bun 1.3.14 can close recycled descriptors during subprocess GC. `colony-mesh` is a private Git dependency pinned in `package.json` and the lockfile. Your SSH identity must have read access to `rfcclub/colony-mesh`; a sibling checkout is unnecessary. CI needs separately provisioned read-only access.

```bash
bun install --frozen-lockfile --ignore-scripts
bash .github/scripts/pin-bun-runtime.sh "$(command -v bun)"
bun run skills:sync
bun node_modules/playwright/cli.js install chromium
bun run typecheck
bun test
bun run --cwd packages/context-engine test
bun run --cwd packages/openclaw-anima-adapter test
bun run build
```

The local alias step keeps nested package scripts on the selected runtime: the locked Tailwind peer otherwise creates a Bun 1.3.14 shim. It verifies the selected executable against `.bun-version` and refuses an unexpected regular file. On Linux, install Chromium system dependencies with the same Playwright CLI and `install --with-deps chromium`.

The `CI` workflow runs on PRs and pushes to `master`. Its first job proves installation and typecheck in an empty Ubuntu 24.04 container with a reaping init; a dependent non-root hosted Ubuntu 22.04 VM job runs the full suite and builds, because the job container denies the user namespaces Chromium needs for its sandbox. It reads `.bun-version`, caches Bun's registry package directories while excluding Git dependency trees, installs the frozen lockfile without lifecycle scripts, verifies the generated local Bun alias against that runtime pin, then runs skills synchronization, typecheck, the full Bun suite and builds. Chromium and its system dependencies come from the locked local Playwright CLI; a sandboxed launch must succeed before tests run. Tests receive temporary HOME/state directories and no provider credentials.

Private dependency access in CI uses a dedicated **read-only** deploy key for the `colony-mesh` repository, stored as the repository Actions secret `COLONY_MESH_DEPLOY_KEY`. Fork pull requests do not receive this secret and cannot install the private dependency: the missing-key failure is explicit.

Context-engine's package script runs its Bun SQLite suites and its Vitest types suite separately. OpenClaw adapter's package script runs Node/Vitest tests; Bun's placeholder tests for Node-only files are not runtime coverage. Build context-engine before the Node adapters (`bun run --cwd packages/context-engine build`).
For a temporary local Mesh override in a disposable development checkout, run `bun link` from the Mesh checkout, then `bun link colony-mesh` from ANIMA. Keep the committed Git dependency and lockfile intact in PRs. All packages under `packages/*` are workspaces; source consumers use explicit `@anima/*` public exports. The hoisted linker preserves the shared tooling layout. Bun reads current library sources; Node adapters use built declarations and JavaScript.

`deploy.sh` stages a bundle manifest without source workspace dependencies. The prepared runtime manifest also omits the checkout-only `postinstall` and `skills:*` commands; skill copy generation runs when installing the source checkout. Its install step needs network access and an SSH identity with read access to the private `rfcclub/colony-mesh` repository.

## CLI Commands

| Command | Description |
|---------|-------------|
| `bun cli talk <agent> <message>` | Send a one-shot message to an agent |
| `bun cli meet <agent1> <agent2> [--turns=N]` | Start a meeting between two agents |
| `bun cli mode <agent> [mode]` | Get or set an agent's permission mode (`plan` / `edit` / `auto`) |
| `bun cli check-mail [agent]` | Check for unread meeting messages |
| `bun cli status` | List all agents and their current status |
| `bun cli session <agent>` | View or manage session state |

## Room Configuration

Each agent lives in a room directory containing a `config.yaml`. Key sections:

A room that does not set `policy.enforce` inherits `warn`: a violating path or shell-pattern check is logged and the tool still runs. Declare the mode explicitly in every room; at startup the server logs one `tool_policy_default_warn` line naming the rooms that inherit this default. `block` refuses the call; `off` skips these checks. The separate guard for GitHub App secret paths stays active even with `off`. Shell pattern matching is not a sandbox. See [Tool Policy](docs-site/tools/policy.md) for the exact rules and limits.

```yaml
identity:
  name: myagent            # unique agent identifier
  label: My Agent          # display name
  identityAnchor: "..."    # inline identity string injected at recency boundary

provider:
  type: wafer-ai           # matches a provider id in providers.d/
  model: GLM-5.1           # default model
  modeMap:                 # optional: per-task-mode model routing
    chatting:
      - wafer-ai@GLM-5.1
    programming:
      - anthropic@claude-sonnet-4-6

policy:
  enforce: warn           # off | warn | block; a room that omits it inherits warn
  allowedRoots:            # directories the agent can access
    - /home/user/workspace
  readOnlyRoots: []        # roots where only read tools are allowed
  allowedTools:            # required when autoModeOptIn is true
    - read
    - grep
    - write
    - bash
  deniedPatterns: []       # shell patterns to block

session:
  defaultMode: auto        # plan | edit | auto
  autoModeOptIn: true      # enables autonomous tool use
  compactThreshold: 60000  # token count before compaction triggers
  maxTokens: 4096          # max output tokens

boot:
  gene: AGENTS.md          # core directive file (system prompt header)
  soul: SOUL.md            # identity narrative (loaded every session)
  sessionContext:           # files loaded into context at boot
    - MEMORY.md
    - ~/substrate/myagent/IDENTITY.md
  extraActions:            # shell commands run at boot
    - label: vibeshift-boot
      run: bun -e '...'

memory:
  type: shared             # module | custom | shared
```

## Provider System

Providers are defined as YAML files in `providers.d/`:

```yaml
# providers.d/openai.yaml
id: openai
label: "OpenAI"
api: openai-completions     # openai-completions | anthropic-messages | openai-responses | generic
baseUrl: https://api.openai.com/v1
apiKey: ${OPENAI_API_KEY}   # env var syntax, also supports ${OAUTH:openai}
models:
  - id: gpt-5.2
  - id: gpt-4.1-mini
```

The `ModeRouter` resolves `type@model` references from room config `modeMap` entries and falls through a chain of providers on failure.

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `ANIMA_ROOMS_DIR` | Path to the rooms directory (default: `~/.anima/rooms`) |
| `ANIMA_STATE_DIR` | Path to state directory for sessions DB and boot ID (default: `./state`, relative to the working directory) |
| `ANIMA_SUBSTRATE_DIR` | Default substrate root when a room sets no `memory.substrateDir` (default: `~/substrate`) |
| `ANIMA_SESSIONS_DB` | Override path to the sessions SQLite database |
| `ANIMA_UI_ENABLED` | Set to `"true"` to start the Agent Town Web UI alongside the server |
| `ANIMA_BIND` | Shared bind address for both servers (default `127.0.0.1`). `ANIMA_UI_HOST` / `ANIMA_CORE_HOST` override it; a non-loopback value requires `ANIMA_API_TOKEN` |
| `ANIMA_API_TOKEN` | Bearer token required on every core route except the health probes and the self-authenticated Telegram webhook, and on every Web UI `/api/*` route (it is also the token the SPA login exchanges for an HttpOnly cookie). Required whenever either server binds to a non-loopback address |
| `ANIMA_API_COOKIE_SECURE` | Set to `1` or `true` to add `Secure` to the login session cookie. Off by default because loopback serves plain HTTP; turn it on behind the documented TLS-terminating reverse proxy |
| `ANIMA_UI_HOST` | Address the Web UI binds to (default `ANIMA_BIND` or `127.0.0.1`; a non-loopback value requires `ANIMA_API_TOKEN`) |
| `ANIMA_UI_ALLOWED_ORIGINS` | Comma-separated origins (for example `http://host.example.com:3000`) that may call the Web UI API besides loopback; also the trusted `Host` names |
| `ANIMA_CORE_HOST` | Address the core API binds to (default `ANIMA_BIND` or `127.0.0.1`; a non-loopback value requires `ANIMA_API_TOKEN`) |
| `ANIMA_CORE_ALLOWED_ORIGINS` | Comma-separated origins (for example `https://core.example.com`) that may call the core API besides loopback; also the trusted `Host` names |
| `PORT` | HTTP server port (default: `3700`) |
| `ANIMA_TELEGRAM_BOT_TOKEN` | Telegram bot token from @BotFather |
| `ANIMA_TELEGRAM_WEBHOOK_SECRET` | Secret token for webhook validation |
| `ANIMA_TELEGRAM_WEBHOOK_URL` | Public URL for Telegram webhook registration |
| `ANIMA_TELEGRAM_POLLING` | Set to `"true"` to use long-polling instead of webhooks |
| `OPENAI_API_KEY` | API key for OpenAI-compatible providers |
| `ANTHROPIC_API_KEY` | API key for Anthropic Claude provider |
| `GEMINI_API_KEY` | API key for Google Gemini provider |
| `WAFER_API_KEY` | API key for Wafer AI provider |

## Project Structure

```
src/
├── agents/          # Agent lifecycle: loader, prompter, session, loop mode
├── agora/           # Inter-agent event bus and colony coordination
├── cartridge/       # Cartridge registry and loader (modular agent extensions)
├── channels/        # Telegram gateway (webhook + polling), channel types
├── config/          # Room config types, YAML parser, validation
├── continuity/      # Staging, crossing, maturation, gate, vibe-shift
├── dream/           # Deep dream (daily cron) and lucid dream (on-demand reflection)
├── evaluation/      # Trust system, escalation, drift detection, evaluation pipeline
├── mcp/             # MCP server manager for external tool integration
├── meeting/         # Meeting room (A2A file-based), mail daemon
├── memory/          # Session store (SQLite), JSONL store, shared adapter, entity store
├── providers/       # Provider interface, registry, mode router, implementations
├── session/         # Session manager, compactor, boot-id detection
├── sovereignty/     # Agent sovereignty controls
├── tools/           # Tool definitions and executor
├── ui/              # Agent Town Web UI (React)
├── utils/           # Shared utilities
├── cli.ts           # CLI entry point
└── server.ts        # HTTP server entry point

rooms/               # Agent room directories (config.yaml + mount/)
providers.d/         # Provider YAML definitions
```

## Docs

| Doc | Contents |
|-----|----------|
| [Architecture](docs/ARCHITECTURE.md) | System overview, subsystems, data flow |
| [Room Config Reference](docs/ROOM_CONFIG.md) | Every `config.yaml` field with types and examples |
| [Provider Setup](docs/PROVIDER_SETUP.md) | `providers.d/*.yaml` format, built-ins, env vars |
| [Agent Boot Sequence](docs/AGENTS.md) | Boot order, identity files, extraActions, snapshots |
| [Telegram Channel](docs/channels/TELEGRAM.md) | Bot setup, env vars, webhook vs polling, routing |
| [CLI Reference](docs/CLI_REFERENCE.md) | All CLI commands and flags |
| [Memory & Sessions](docs/MEMORY.md) | SQLite schema, compaction, branching, MEMORY.md |
| [Server Operations](docs/SERVER_OPS.md) | Running in production, process management, logs |
| [Agent Town UI](docs/AGENT_TOWN_UI.md) | Web UI setup and features |

## Testing

```bash
bun test
```

## License

MIT. See `LICENSE`.

### Core HTTP access (port 3700)

The core server binds to `127.0.0.1` by default. Local CLI, deploy-health and
identity-runtime callers continue to work without an Origin header. Every route,
including `/ai/v1/*`, continuity and Telegram webhooks, rejects untrusted Host
headers and cross-origin browser mutations before dispatch.

Set `ANIMA_CORE_HOST` to opt into another bind address and list trusted public
origins in `ANIMA_CORE_ALLOWED_ORIGINS` (comma-separated, full scheme/host/port).
These settings are independent of `ANIMA_UI_HOST` and `ANIMA_UI_ALLOWED_ORIGINS`.
A non-loopback core bind also requires `ANIMA_API_TOKEN`; with a token set the
core listener is **deny by default**, so every route (`/api/*`, `/ai/v1/*`,
`/internal/continuity/*`, `/dream`, anything else) needs the bearer token or
session cookie. The Host/Origin check is still worth keeping: it is **not
authentication**, and only the token is.

Telegram polling needs no inbound exposure. Webhooks require a trusted proxy
Host (configured above) and the existing Telegram secret token; neither guard
is exempted.

### Remote access

Both HTTP servers bind to `127.0.0.1` by default. That is the whole boundary for
a local install: nothing on the LAN can reach the API or the Web UI.

To reach ANIMA from another machine, set `ANIMA_BIND` (or `ANIMA_UI_HOST` /
`ANIMA_CORE_HOST` individually) **and** `ANIMA_API_TOKEN`. Startup refuses a
non-loopback address without a token, with an explanatory error, rather than
serving an unauthenticated API. With a token configured the core listener is
deny by default: every route — `/api/*`, `/ai/v1/*`, `/internal/continuity/*`,
`/dream`, `/reflection/tick`, SSE streams included — needs
`Authorization: Bearer $ANIMA_API_TOKEN` or the SPA's session cookie:

```bash
# Tailscale: bind the tailnet address only, never 0.0.0.0, and trust that hostname
TAILNET="$(tailscale ip -4)"
ANIMA_BIND="$TAILNET" \
ANIMA_API_TOKEN="$(openssl rand -base64 32)" \
ANIMA_UI_ALLOWED_ORIGINS="http://$TAILNET:3000" \
ANIMA_CORE_ALLOWED_ORIGINS="http://$TAILNET:3700" \
  bun start
curl -H "Authorization: Bearer $ANIMA_API_TOKEN" "http://$TAILNET:3700/api/colony"
```

The `*_ALLOWED_ORIGINS` entries are what make the Host/Origin guard trust the
tailnet hostname; without them a browser page served from that address would be
refused with 403 before the token is even checked.

Browser clients: open the Web UI, which shows a token prompt and exchanges it at
`POST /api/login` for an `HttpOnly; SameSite=Strict` session cookie (one hour,
cleared by `POST /api/logout`). `EventSource` cannot send headers, so that
cookie is what keeps the live streams working. Behind a TLS-terminating proxy,
set `ANIMA_API_COOKIE_SECURE=1` so the cookie also carries `Secure` and is never
sent over plain HTTP.

Wrong bearer tokens and login attempts are throttled: ten failures inside a
minute pause further wrong guesses for a minute (`429` with `Retry-After`).
A valid token or a successful login is never locked out, so an attacker cannot
use the throttle to deny the operator access. Missing credentials are simply
refused and do not count toward the limit.

Three supported shapes:

| Shape | Configuration |
|---|---|
| Local only (default) | nothing; both servers on `127.0.0.1` |
| Tailscale | `ANIMA_BIND=<tailnet ip>` + `ANIMA_API_TOKEN` + the tailnet origins in `ANIMA_UI_ALLOWED_ORIGINS` / `ANIMA_CORE_ALLOWED_ORIGINS`; TLS is the tailnet's |
| Reverse proxy | bind loopback, forward to it, terminate TLS at the proxy; add the public host to `ANIMA_UI_ALLOWED_ORIGINS` / `ANIMA_CORE_ALLOWED_ORIGINS` and send the bearer token from the proxy or the client |

Only these routes stay reachable without the token: `GET /health` and
`GET /api/health` (liveness probes that return no operational data), the session
exchange itself — `POST /api/login`, which takes the token and returns the cookie
described above and is throttled like a wrong bearer token, and
`POST /api/logout`, which clears it — and `POST /webhook/telegram` (which
authenticates the caller with Telegram's own secret token header). None of them
answers operational data. Everything else needs the token or a session cookie.
This is the same token for the CLI, the desktop wrappers, the
eli/bruno/identity runtimes (they read `ANIMA_API_TOKEN` for their continuity
calls) and any script that calls the HTTP API. The Web UI server keeps every
other `/api/*` route behind the token; its SPA shell and static assets stay
public so the login page can load.


### Repository-local OpenSpec skills

`skills/openspec-*` is the canonical source for the four OpenSpec skills. `bun install`
runs `bun run skills:sync`, creating ordinary `SKILL.md` copies under the repository's
`.agent`, `.claude`, `.codex`, `.factory`, `.gemini`, and `.qwen` skill directories.
Generated copies and their ownership manifests are ignored; other skills are preserved.
Use `bun run skills:check` for a read-only drift check, or `bun run skills:sync` after
editing a canonical source. If install used `--ignore-scripts`, run sync explicitly.

Sync refuses locally edited or unknown conflicting copies and symlink paths before
writing any target. Reconcile the named file with its canonical source manually and
rerun; do not discard an edit to make install pass. A stale owned copy is safe to update.
A regular `.DS_Store` Finder metadata file in a canonical skill directory is ignored
and never copied; symlinks, directories and other extra assets are refused.
This maintenance command assumes one local operator and is not a concurrent filesystem
sandbox. Agent skill discovery also depends on the agent's project trust and skill
settings; copied files alone are not evidence of a live session loading them.

Generated graphs, runtime `state/`, build metadata, backup files, package tarballs,
review output and `_archive/` copies are ignored. Regenerate local code graphs with
`graphify extract . --code-only --no-cluster`, then refresh using `graphify update .`.
Only the optional graph report remains tracked. Package installation uses Bun lockfiles.

The identity-client recall hook has [bounded per-session recall deduplication](docs/recall-session-dedup.md), including its privacy limits and decision budget.

On the first eligible turn that names one of anima, orca, colony-mesh or garden-hub (or runs inside its directory), the same hook injects that project's short [orientation head](docs/project-orientation.md), with its source and date. A head is never repeated while the session seen-state holds, and a deferred or filtered one stays eligible. `bun scripts/claude/orientation-freshness.ts` reports a head whose source is newer than its recorded date.

A session can write its wrap-up to Hindsight as [one structured document](docs/hindsight-wrapup.md) instead of leaving the record to transcript extraction. That is the manual writer and the recorder for the 20-session comparison that decides whether transcript retention is still needed (#674); transcript retention is unchanged, and the comparison has no counts yet.

### Native identity watcher integration tests

`bun test` always runs the watcher subscription, debounce and shutdown contracts
in isolated child processes with synthetic events and a controlled clock.
These contracts do not prove native filesystem event delivery or native timer accuracy.
On macOS with Bun 1.3.14 or 1.4.4, the two OS integration cases are opt-in; other
platforms and Bun versions run them by default:

```sh
ANIMA_TEST_OS_WATCH=1 bun test ./src/identity-runtime/core-identity-watcher.test.ts
```

Quarantined by default only on macOS/Bun 1.3.14 and 1.4.4: `SC-019/020: a burst of changes across watched files triggers exactly one rebuild`
and `SC-021: a change inside cacheDir never triggers a rebuild`.
Native event delivery has not been verified on those runtimes, so the skips are not passes. Keep this command separate and bounded
when investigating native watcher behavior.

CI supported-host exclusions: 28 Seatbelt integration cases in work/workspace, work/host-git-boundary and web-chat/{tool-boundary,session,startup,tool,host} run on Darwin with `/usr/bin/sandbox-exec`; other hosts print a reason and skip those cases. Unsupported web-chat activation is tested separately and must refuse before spawning. Skipped tests are not passes.

## Per-agent config: memory backend and continuity tenant

Agent names never select behaviour in core code. A room's `config.yaml` does:

```yaml
memory:
  backend: entity-store   # abel-mem | bruno-entity | entity-store | module | custom
  substrateDir: ~/substrate   # source of the substrate.map.yaml lookup
continuity:
  tenant: generic         # selects the continuity service config
```

- Without `memory.backend`, a room with `type: shared` or `crossSessionBootstrap: true` gets `entity-store`; any other room has no cross-session store. An unknown value is rejected when the config loads.
- `entity-store` keeps its database at `~/.anima/agents/<agent>/memory.db`. The room's context database is `<rooms-dir>/<agent>/context.db`.
- Rooms that used the old name-based behaviour must set it: `bruno` needs `memory.backend: bruno-entity`, `memory.substrateDir: ~/substrate` and `continuity.tenant: bruno`; `eli` needs `continuity.tenant: eli`. Rooms with no tenant that appear in the roster use the generic continuity service.
- `src/core/paths.ts` (`AnimaPaths`) is the only module that reads `ANIMA_ROOMS_DIR`, `ANIMA_STATE_DIR` and `ANIMA_SUBSTRATE_DIR` or resolves anima paths from the home directory. The loader logs each agent's resolved backend and paths at load.
