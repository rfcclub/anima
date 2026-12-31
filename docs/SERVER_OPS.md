# Server Operations

Running ANIMA in production — deployment, monitoring, and troubleshooting.

## Running 24/7

### systemd Service

Create a user service file at `~/.config/systemd/user/anima.service`:

```ini
[Unit]
Description=ANIMA Agent Nexus
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/work/anima
Environment=ANIMA_UI_ENABLED=true
Environment=PORT=3700
Environment=ANIMA_UI_PORT=3710
Environment=ANIMA_TELEGRAM_BOT_TOKEN=...
Environment=ANIMA_TELEGRAM_WEBHOOK_SECRET=...
Environment=ANIMA_TELEGRAM_WEBHOOK_URL=https://<tunnel>.trycloudflare.com
ExecStart=%h/.bun/bin/bun run src/server.ts
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=anima

[Install]
WantedBy=default.target
```

Enable and start:

```bash
systemctl --user daemon-reload
systemctl --user enable anima.service
systemctl --user start anima.service

# Check status
systemctl --user status anima.service

# View logs
journalctl --user -u anima.service -f
```

### Environment Variables in systemd

Set API keys and configuration in the service file or use `EnvironmentFile`:

```ini
EnvironmentFile=%h/.config/anima/env
```

```bash
# ~/.config/anima/env
ANTHROPIC_API_KEY=sk-ant-api03-...
GEMINI_API_KEY=...
ANIMA_UI_ENABLED=true
ANIMA_TELEGRAM_BOT_TOKEN=123:abc
ANIMA_TELEGRAM_WEBHOOK_SECRET=my-secret
ANIMA_TELEGRAM_WEBHOOK_URL=https://example.trycloudflare.com
```

### Core HTTP binding and trusted hosts

The core server (port `3700`) and the Web UI server (port `3000`) bind to
`127.0.0.1` by default. Local callers — deploy health checks, the CLI and
identity-runtime — keep working with no configuration because they send no
`Origin` and no token is required on a loopback listener. Every route is
refused for an untrusted `Host` and for a cross-origin browser mutation before
dispatch.

| Variable | Purpose |
|----------|---------|
| `ANIMA_BIND` | Shared bind address for both servers (default `127.0.0.1`); the per-server variables override it |
| `ANIMA_API_TOKEN` | Bearer token for `/api/*` on both servers, and the token the SPA login exchanges for an HttpOnly cookie. Required whenever a listener binds to a non-loopback address |
| `ANIMA_API_COOKIE_SECURE` | Set to `1` or `true` to add `Secure` to the login session cookie (default off, because loopback serves plain HTTP); enable it behind the documented TLS-terminating reverse proxy |
| `ANIMA_CORE_HOST` | Address the core API binds to (default `ANIMA_BIND` or `127.0.0.1`) |
| `ANIMA_CORE_ALLOWED_ORIGINS` | Comma-separated origins (for example `https://core.example.com`) that may call the core API besides loopback; also the trusted `Host` names for a reverse proxy or tunnel |
| `ANIMA_UI_HOST` | Address the Web UI binds to (default `ANIMA_BIND` or `127.0.0.1`) |
| `ANIMA_UI_ALLOWED_ORIGINS` | Comma-separated origins that may call the Web UI API besides loopback, plus their trusted `Host` names |

A non-loopback bind without `ANIMA_API_TOKEN` is a startup failure, not a
warning: the process exits non-zero with an explanatory message. With a token
configured the core listener is **deny by default**: every route it serves
(`/api/*`, `/ai/v1/*`, `/internal/continuity/*`, `/dream`, `/reflection/tick`,
anything else) needs `Authorization: Bearer $ANIMA_API_TOKEN` or the Web UI
login cookie. Only these exemptions exist: `GET /health` and `GET /api/health`
(liveness probes that return no operational data), `POST /api/login` and
`POST /api/logout` (the session exchange itself, which must be reachable before
a cookie exists; the login attempt is throttled like a wrong bearer token and
neither route returns operational data) and `POST /webhook/telegram` (which
authenticates the caller with Telegram's own secret token header). The Web UI
listener keeps every other `/api/*` route behind the token; its SPA shell and
static assets stay public so the login page can load. The token is compared
through SHA-256 digests with `timingSafeEqual`, so neither its content nor its
length leaks. Wrong bearer tokens and wrong `POST /api/login` attempts are
throttled: ten failures inside a minute pause further wrong guesses for one
minute (`429` with `Retry-After`). A valid token and a successful login are
never locked out, and requests that present no credentials do not count, so
background unauthenticated traffic cannot deny the operator access.

Behind a TLS-terminating proxy, set `ANIMA_API_COOKIE_SECURE=1` so the session
cookie is marked `Secure`. It stays off by default because the default transport
is plain HTTP on loopback, where a `Secure` cookie would not be stored.

The Host/Origin guard is not client authentication and not bearer
authentication; the token is. Keep both. Telegram polling needs no inbound
path. Remote access shapes (local, Tailscale, reverse proxy) are described in
[the Remote access section of docs/REFERENCE.md](REFERENCE.md#remote-access).

Telegram webhook mode stays supported, but a public tunnel must not expose the
whole core API. Only `POST /webhook/telegram` may be forwarded from the public
endpoint; configure the proxy or tunnel to reject every other method and path,
so `/ai/v1/*`, `/dream`, `/internal/continuity/*` and the rest stay on the private
listener. Point the proxy at a core server bound to `ANIMA_CORE_HOST` and add
the tunnel host to `ANIMA_CORE_ALLOWED_ORIGINS` so the forwarded `Host` is
trusted; the webhook's secret token check is unchanged and still answers 401
without it. That secret protects only the webhook handler, so authenticate and
rate-limit the public endpoint at the proxy (or with a token on any route you
expose) too.

## Logging

ANIMA uses structured JSON logging. Every log line is a JSON object:

```json
{
  "level": "info",
  "ts": "2026-05-17T12:00:00.000Z",
  "msg": "request",
  "method": "GET",
  "path": "/health"
}
```

### Log Levels

| Level | Meaning |
|-------|---------|
| `info` | Normal operations: requests, query start/complete, server start |
| `error` | Failures: provider errors, unhandled exceptions |

### Key Log Messages

**Request logging:**
```json
{"level":"info","ts":"...","msg":"request","method":"GET","path":"/status"}
```

**Provider query start:**
```json
{"level":"info","ts":"...","msg":"claude query start","agent":"bruno","mode":"plan"}
```

**Provider query complete:**
```json
{"level":"info","ts":"...","msg":"claude query complete","agent":"bruno","mode":"plan","durationMs":1234}
```

**Provider query failed:**
```json
{"level":"error","ts":"...","msg":"claude query failed","agent":"bruno","mode":"plan","code":"AUTH_ERROR","retryable":false,"durationMs":234}
```

**Server lifecycle:**
```json
{"level":"info","ts":"...","msg":"server started","port":3700}
```

### Viewing Logs

With systemd:
```bash
# Follow logs
journalctl --user -u anima.service -f

# Last 100 lines
journalctl --user -u anima.service -n 100

# Errors only
journalctl --user -u anima.service -p err

# Since today
journalctl --user -u anima.service --since today
```

With direct output (development):
```bash
bun start 2>&1 | tee anima.log
```

## Daily budget caps

Agents can have a daily spend cap (anima #30). The server reads the caps once at start, so a
change to a cap needs a restart. Approvals of extra budget take effect without one.

- **Colony default:** `$ANIMA_HOME/budget.yaml` (default `~/.anima/budget.yaml`), or the file named
  by `ANIMA_BUDGET_CONFIG`. It holds a `budget:` block with the same fields as a room's
  [`budget` block](ROOM_CONFIG.md#budget--daily-spend-cap-optional); it applies to every agent
  and a room's own block overrides it field by field.
- **Per agent:** the `budget:` block in the room's `config.yaml`. An invalid block is logged as
  `room budget ignored` and that agent falls back to the colony default.
- **Notice:** at `warnAt` and again at the cap, the server sends a Telegram message to the chat in
  `ANIMA_BUDGET_NOTIFY_CHAT_ID` when a Telegram gateway is running: at most one warning notice and
  one cap notice per agent per day, plus one more cap notice after each approval is used up.
  Without it the notices are only logged.
- **At the cap:** by default (`onExceed: request`) the agent's autonomous model calls (reflection
  ticks, expeditions, shared meetings and encounters) stop and the cap notice asks for more budget.
  `pause` stops them until the next day. `downgrade` keeps them going only on the models listed in
  `downgradeTo`. Direct chat is never stopped.
- **Approving more budget:** `anima budget approve <agent> <usd>` adds that amount to the agent's
  cap for its current day (in the agent's own time zone). Approvals are kept in
  `$ANIMA_HOME/budget-approvals.json` (or the file named by `ANIMA_BUDGET_APPROVALS`) and read on
  each check; approvals older than 31 days are dropped when a new one is written.

Log lines to watch: `budget guard enabled` at start, `budget state changed` on every change of an
agent's state (`ok`, `warn`, `exceeded`) and on each new day, `budget warning`, and
`[reflection] <agent>: tick skipped, daily budget cap reached`. If the ledger cannot be read the
guard logs `budget spend could not be read` and treats the agent as within budget; an unreadable
approvals file logs `budget approvals could not be read` and the configured cap applies.

## Work-lane provider slots without a restart

The order lane's provider slots (`ANIMA_WORK_ORDER_PROVIDERS`, and the
`ANIMA_WORK_ORDER_KIRO_*` settings) are read at start, and again on a poll while the server runs
(rfcclub/anima#1334). The poll reads the slot keys from the operator's env file when it exists
(`ANIMA_ENV_FILE`, else `$ANIMA_HOME/anima.env`, else `~/.anima/anima.env`) and otherwise the
process environment, so editing the file and waiting one poll interval moves the slots:

- The new value is parsed and validated by the same parser as at start. A value that does not
  parse, names a provider the host does not have, or has a bad kiro setting is refused as a whole
  and logged as `order lane slot change refused; keeping the current slots`; the slots in use stay.
- An accepted change is logged as `order lane providers changed` with the resulting slot list.
- Orders already running finish on the slot they started on. The next claim reads the new list.
  A shrink carries the running sessions: no further claim starts on that slot until the count is
  below the new limit, and nothing is killed to make the numbers fit.
- A Kiro work slot takes a repository named in `ANIMA_WORK_ORDER_KIRO_REPOS` only when it is public. To let it
  take a repository that is not public, name it in `ANIMA_WORK_ORDER_KIRO_PRIVATE_REPOS` (comma-separated
  `owner/repo`). That sends the repository's code to Kiro.

### Lane file (work and review lanes)

One operator-only file sets the providers, the slot count of each and the priority between them
for both lanes (rfcclub/anima#1358). The path is `ANIMA_LANES_FILE`, else `$ANIMA_HOME/lanes.json`,
else `~/.anima/lanes.json`. Agents and workers have no tool that writes it.

```json
{
  "work":   [{ "provider": "claude", "model": "opus", "slots": 2, "priority": 10 }],
  "review": [{ "provider": "claude", "model": "sonnet", "slots": 2 },
             { "provider": "gemini", "model": "pro", "slots": 1, "priority": 5 }]
}
```

- `priority` is a number, higher first, default 0; equal priorities keep the file order. The first
  provider with a free slot takes the next order. A review turn runs on the provider and model of
  its slot.
- The `review` list also takes `{ "provider": "kiro", "model": "auto", "slots": 2, "priority": 5 }`
  (rfcclub/anima#1466). When the list holds only that entry, every review runs through Kiro Crew. The
  optional `repos` list (`["owner/repo"]`) is the slot's own repository allow-list; unset means every
  repository the review lane covers. The `work` list still refuses `kiro`; its slots stay in the env file.
  A Kiro review session runs in the same read-only review checkout, with no GitHub token, no
  `--approval-mode trust` and a sanitized environment, and writes its verdict to a file in the order's
  scratch directory. The host reads it and posts it under the assigned reviewer's identity. A missing or
  unreadable verdict, a timeout, a question and a self-review are never an approval. A Kiro failure or
  an exhausted credit budget returns the order to the queue and the slot rests for five minutes, so
  another slot takes it. Credits go on the order, the slots count toward the shared session limit, and
  the binary and `ANIMA_WORK_ORDER_KIRO_BUDGET` are the same as for work slots.
- The review agent is an operator-installed file, `~/.kiro/agents/<name>.json`, named by
  `ANIMA_KIRO_REVIEW_AGENT`; set `ANIMA_KIRO_REVIEW_ACCEPTED=1` only after a live run that asks for shell, read,
  write and MCP use shows no tool call. kiro-cli's V3 engine refuses an agent that has `allowedTools` or
  `toolsSettings` without a `permissions` block, so leave both out:
  `{"name":"<name>","prompt":"...","tools":[],"mcpServers":{},"includeMcpJson":false,"includePowers":false}`.
  The host reads the `stream-json` events and accepts an answer only while the selected mode is that agent.
- A lane the file does not name keeps its other source: `ANIMA_WORK_ORDER_PROVIDERS` for work, the
  reviewer's own provider for review. With no file, nothing changes. The file's `work` list replaces
  the env list, including any `kiro` slots.
- The server re-reads the file on each poll. A change is logged as `work lane providers changed` or
  `review lane providers changed`. A file that does not parse, names an unknown provider or breaks a
  limit is refused as a whole, logged once as `... lane file change refused; keeping the current
  slots`, and the settings in use stay.
- Lowering a count stops no running session. Only new claims follow the new numbers.

## Health Monitoring

### Health Endpoint

```
GET /health
```

Response:
```json
{
  "status": "ok",
  "version": "0.1.0",
  "uptime": 86400.5,
  "agents": ["bruno", "cleo", "eli", "sam", "milo", "lena", "ivan"]
}
```

**Fields:**
- `status` — `"ok"` if server is running
- `version` — ANIMA version
- `uptime` — seconds since server start
- `agents` — list of configured agent names

### Status Endpoint

```
GET /status
```

Response:
```json
{
  "agents": [
    {
      "name": "bruno",
      "label": "Bruno",
      "provider": "claude",
      "mount": "ok",
      "lastSession": "2026-05-17T14:30:00.000Z"
    }
  ]
}
```

### Monitoring Script

```bash
#!/bin/bash
# check-anima.sh — basic health check

RESPONSE=$(curl -s http://localhost:3700/health)
STATUS=$(echo "$RESPONSE" | jq -r '.status')

if [ "$STATUS" != "ok" ]; then
  echo "ANIMA health check FAILED: $RESPONSE"
  exit 1
fi

AGENT_COUNT=$(echo "$RESPONSE" | jq '.agents | length')
echo "ANIMA OK — $AGENT_COUNT agents running"
```

## Session Management

### Colony Endpoint

```
GET /colony
```

Returns the full colony manifest with all agents, substrates, boot sequences, and squads, as defined in `data/colony.json`.

### Session Storage

Sessions are stored as JSONL files:
```
rooms/<agent>/sessions/
├── 2026-05-15.jsonl
├── 2026-05-16.jsonl
└── 2026-05-17.jsonl
```

Each line is a JSON event with at least:
```json
{"timestamp":"...","type":"message","sessionId":"uuid","role":"user","content":"..."}
```

### Session Compaction

When a session exceeds the `compactThreshold` (default: 60,000 tokens), the compactor:

1. Takes all turns up to the current point
2. Sends them to the provider with a summarization prompt
3. Saves the summary as a "baseline" event
4. Future turns reference the baseline instead of full history

This keeps context windows manageable for long-running agents.

### Checking Session Status

```bash
bun cli session status bruno
```

Returns the current session ID, turn count, estimated tokens, and whether a baseline exists.

### Viewing Session History

```bash
# Read today's session file
cat rooms/bruno/sessions/$(date +%Y-%m-%d).jsonl | jq .
```

## Backup & Restore

### What to Backup

```
rooms/                  # Agent rooms + sessions
├── */config.yaml       # Agent configs
├── */sessions/         # Session history
└── _meeting/           # Meeting transcripts

~/.anima/               # Global config
├── providers.d/        # External provider registry
└── mode-map.yaml       # Global mode routing
```

### Backup Script

```bash
#!/bin/bash
# backup-anima.sh

BACKUP_DIR="/home/user/backups/anima"
DATE=$(date +%Y-%m-%d)
tar -czf "$BACKUP_DIR/anima-$DATE.tar.gz" \
  -C /home/user/work/anima rooms/ \
  -C /home/user .anima/
```

### Restore

```bash
tar -xzf anima-2026-05-17.tar.gz -C /tmp/restore
cp -r /tmp/restore/rooms/* /home/user/work/anima/rooms/
cp -r /tmp/restore/.anima/* /home/user/.anima/
```

## Troubleshooting

### Server Won't Start

```bash
# Check port is available
lsof -i :3700

# Check Bun version
bun --version    # should be >= 1.3.11

# Check dependencies
bun install
```

### Agent Mount Missing

```bash
# Check mount symlink
ls -la rooms/bruno/mount/

# If broken, recreate
ln -sf /path/to/substrate rooms/bruno/mount/bruno
```

### Provider Errors

See [Provider Setup](PROVIDER_SETUP.md#debugging-provider-issues) for provider-specific troubleshooting.

### Session File Corruption

If a JSONL file gets corrupted (e.g., partial write during crash):

```bash
# The system auto-recovers on next read:
# - Last truncated line is discarded
# - A recovery event is logged
# - The session continues normally

# Check for recovery events
grep '"type":"recovery"' rooms/*/sessions/*.jsonl
```

### High Token Usage

If agents are consuming too many tokens:

1. Lower the `compactThreshold` in room config
2. Reduce `maxTokens` to cap responses
3. Check for large boot files in `boot.additional`
4. Review meeting transcripts — old transcripts can be archived

### Mail Circuit Breaker Triggered

If you see: `mail circuit breaker: <agent> has N unread A2A messages`

- The agent has >50 unread messages
- Run `bun cli check-mail <agent>` to clear them
- Or manually delete old meeting transcripts

## Directory Layout Reference

```
anima/
├── src/                 # Source code (don't touch in production)
├── rooms/               # Runtime data — backup this!
│   ├── _meeting/        # Meeting transcripts (git-tracked)
│   │   └── <topic>/
│   │       └── <date>.md
│   ├── bruno/
│   │   ├── config.yaml
│   │   ├── SOUL.md      # (or symlink to substrate)
│   │   ├── mount/       # (symlink to substrate)
│   │   └── sessions/
│   │       └── <date>.jsonl
│   ├── cleo/
│   └── ...
├── docs/                # Documentation
├── test/                # Tests
└── openspec/            # Spec registry
```

## Deploying the public default branch (private overlay)

`scripts/deploy.sh` can deploy the public default branch. Identity data stays outside every repository.

- Set `ANIMA_OVERLAY_DIR` to a directory holding `colony.json` (the real roster), `mapping.json` (`{"placeholder": "real"}`) and an optional `files/` tree. The mapping is applied to a copy of the source before the build. The overlay is never copied into the repository, a log or a commit.
- Before anything is copied, the deploy compares the build roster with the runtime roster. If they differ and no overlay is set, it stops and says why. If an overlay roster differs, it stops unless `ANIMA_ALLOW_ROSTER_CHANGE=1`. The previous roster is saved to `backups/colony.json.<version>`.
- After the health check the deploy prints the deployed commit and the branch head, and appends time, commit, version, why (`DEPLOY_REASON`), evidence and undo to `$ANIMA_WORK_LOG` (default `logs/deploy-work-log.md`).
- Rollback: check out the previous commit and run `scripts/deploy.sh` again. To restore a roster, copy the file from `backups/`.

## Push relay (agents without a GitHub credential)

A remote agent hands over a git bundle of one branch `agent/<sender>/<topic>` plus a manifest (`sender`, `repo`, `branch`, `title`, `body`). The trusted host runs `bun scripts/push-relay.ts <bundle> <manifest.json>`, or `--dir <exchange-dir>` for every `<name>.manifest.json` beside its `<name>.bundle`.

The relay refuses, and pushes nothing, unless: the bundle updates only that branch, builds on the current default branch, changes no submodule or hook file, stays under the size limit, has only allowed commit identities, and passes the publish guard in public and history mode. It then pushes, opens a draft pull request, assigns the merge bot and arms auto-merge.

Set on the host: `RELAY_BOT_EMAIL`, `RELAY_MERGE_BOT`, optionally `RELAY_IDENTITIES` (JSON `{"<sender>": ["<noreply email>"]}`), `RELAY_LOG`, `RELAY_MAX_BUNDLE_BYTES` (default 20 MiB). Git and `gh` use the host's own credentials. Each hand-over appends one JSON line to the log, refusals included.
