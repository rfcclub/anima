# Room Configuration

Each agent room is configured via a `config.yaml` file. This document explains every field.

**File location:** `rooms/<agent-name>/config.yaml`

## Complete Example

```yaml
identity:
  name: bruno
  label: Bruno

provider:
  type: claude
  model: claude-sonnet-4-6
  modeMap:
    programming:
      - claude@claude-sonnet-4-6
    chatting:
      - gemini@gemini-2.0-flash

policy:
  allowedRoots:
    - /home/user/papers
    - /home/user/work
  readOnlyRoots:
    - /home/user/substrate
    - /etc
  allowedTools:
    - read
    - grep
    - glob
    - edit
    - write
  deniedPatterns:
    - rm -rf
    - git push --force
    - DELETE FROM

session:
  defaultMode: plan
  autoModeOptIn: false
  compactThreshold: 60000
  maxTokens: 16000

boot:
  soul: SOUL.md
  additional:
    - PREFACE.md
    - MEMORY.md
```

---

## `identity` — Agent Identity

```yaml
identity:
  name: bruno        # required, string — agent identifier
  label: Bruno       # required, string — display name
```

- `name` must match the directory name under `rooms/`
- `label` is used in UI and status output

---

## `provider` — LLM Backend

```yaml
provider:
  type: claude      # required — "claude" | "gemini" | "qwen" | "codex" | "router"
  model: claude-sonnet-4-6  # optional — model override
  modeMap:          # optional — per-task-mode routing
    programming:
      - claude@claude-sonnet-4-6
    chatting:
      - gemini@gemini-2.0-flash
    creative:
      - fireworks@llama-4-maverick
    philosophy:
      - claude@claude-opus-4-7
```

### Provider Types

| Type | Requires | Notes |
|------|----------|-------|
| `claude` | `ANTHROPIC_API_KEY` | Uses Claude Agent SDK with sandboxing |
| `gemini` | `GEMINI_API_KEY` | Uses Google Generative AI SDK |
| `qwen` | *(external)* | External provider via registry |
| `codex` | *(external)* | External provider via registry |
| `router` | `providers.d/` + `mode-map.yaml` | Routes to best model per task mode |

### Mode Map Format

The mode map maps task modes to prioritized model references:
```
<provider-id>@<model-id>
```

The router tries models in order, falling back on errors. Additional external providers can be registered — see [Provider Setup](PROVIDER_SETUP.md).

### Fallback Chain (optional)

When using `type: router`, you can configure a per-agent provider fallback chain with independent retry counts. This gives the agent autonomous resilience against provider outages — no manual config changes needed when a provider goes down.

```yaml
provider:
  type: router
  model: example-model-large  # primary model
  retry: 3                # retry primary 3x before falling back
  fallback:               # ordered list of backup providers
    - model: example-model-medium
      type: exampleprov
      retry: 2            # retry this fallback 2x
    - model: gemini-2.5-pro
      type: gemini
      retry: 1            # retry last fallback 1x
```

**How it works:**
1. The router tries the primary provider first, retrying up to `retry` times on transient errors (SERVER_ERROR, TIMEOUT, RATE_LIMITED, QUOTA_EXHAUSTED).
2. If all retries fail, the provider's circuit breaker opens (2+ failures triggers OPEN). The router moves to the first fallback.
3. Any fallback provider with an OPEN breaker is skipped immediately.
4. If a trial on a half-open breaker succeeds, it closes; if it fails, it re-opens with extended cooldown.
5. If the entire chain is exhausted, a `ProviderError("all providers exhausted")` is returned.

**Default retry counts:**
- Primary: `retry` defaults to 3
- First fallback: `retry` defaults to 2
- Subsequent fallbacks: `retry` defaults to 1

**Backward compatibility:** Agents without a `fallback:` field continue to use the existing modeMap fallback behavior. Agents that set `type` to a specific provider (e.g., `claude`, `gemini`) without `type: router` are unaffected.

**Circuit breaker file:** Shared provider health state is stored in `~/.anima/breaker.json`. Cooldown is 5 minutes. Stale entries (>24h) are auto-purged. Override the path with `ANIMA_BREAKER_FILE` env var.

---

## `policy` — Security & Tool Access

```yaml
policy:
  allowedRoots:           # required — directories agent can access
    - /home/user/papers
  readOnlyRoots:          # optional — read-only mounts
    - /home/user/substrate
  allowedTools:           # optional — tools for auto mode
    - read
    - grep
    - glob
    - edit
  deniedPatterns:         # optional — blocked command regexes
    - rm -rf
    - git push --force
```

### Field Details

- **`allowedRoots`** *(required, string[])* — File system roots the agent is permitted to access. All other paths are denied.
- **`readOnlyRoots`** *(optional, string[])* — Subset of allowedRoots that are read-only. Writes to these paths are denied even in edit mode.
- **`allowedTools`** *(optional, string[])* — Required when `autoModeOptIn: true`. Whitelist of permitted tools in auto mode. Valid tools: `read`, `write`, `edit`, `grep`, `glob`, `bash`, `web_search`, `web_fetch`, `anima_exec` (Code Mode), etc.
- **`deniedPatterns`** *(optional, string[])* — Shell command patterns to block. Each entry is a regular expression matched against the whole command line; a pattern that does not compile is a config error and the room refuses to load.
- **`anima_exec`** *(optional tool)* — Code Mode, off unless listed in `allowedTools`. One call runs a bounded JSON program of read-only steps (`read`, `grep`, `glob` — each also listed in `allowedTools`), plus `pick`/`join` steps, and returns the derived value with a per-step trace. Every step runs through the same executor and `ToolPolicy` as a direct call; the serialized arguments are capped at 16,000 characters, at most 32 steps, `pick.where` is a literal line match (leading `^`/trailing `$` anchor it) of at most 256 characters, a cumulative 500,000-character materialization budget is charged before substitution/filtering/joining, saved and returned values are cut at the same 8,000-character cap, and a refused step is listed under `refused` (with `ok: false`) and saves nothing, so its error text never becomes `result`. See `openspec/changes/code-mode-anima-exec/design.md`.

### Mode Behavior

| Mode | Tools Available | Write Access |
|------|----------------|--------------|
| `plan` | None | Read-only |
| `edit` | All | Within allowedRoots (excluding readOnlyRoots) |
| `auto` | Only allowedTools list | Within allowedRoots (excluding readOnlyRoots) |

---

## `session` — Session Settings

```yaml
session:
  defaultMode: plan           # required — "plan" | "edit" | "auto"
  autoModeOptIn: false        # default: false — must be true for auto mode
  compactThreshold: 60000     # default: 60000 — tokens before compaction (talk path: replaces T when set)
  maxTokens: 16000            # optional — max response tokens
  contextWindow: 200000       # optional — the model's context window, used by the talk path's compaction trigger
  resetAfterDream: true       # default: true — reset idle sessions after the nightly consolidation
  resetIdleMs: 1800000        # default: 1800000 — idle threshold for that reset (ms)
  talkRotateAgeMs: 86400000   # default: 86400000 — rotate an open talk session older than this (ms)
  talkRotateTurns: 200        # default: 200 — rotate an open talk session with more turns than this
```

- **`defaultMode`** — The initial permission mode for new sessions.  
- **`autoModeOptIn`** — Must be explicitly set to `true` to enable auto mode. If `true`, `policy.allowedTools` is required.  
- **`compactThreshold`** — When the session's estimated token count exceeds this, the compactor summarizes old turns into a baseline.  
- **`maxTokens`** — Cap on response tokens from the provider. This is the reply cap, **not** the context window.
- **`contextWindow`** — The model's context window. The Town talk path compacts a session when its context before a turn and its predicted context after the turn both exceed T = 50% of `min(contextWindow, 256000)`, and bounds the prior history it sends to T. Unset, the window is taken as 256,000 (so T is 128,000). Do not put the response cap here. A `compactThreshold` you actually write replaces T; the 60,000 default does not. This arithmetic rule is the whole talk trigger: there is no configuration flag for a model-based compaction decision.
- **`resetAfterDream`** — Whether the nightly consolidation ends this agent's idle `talk` and `ui` sessions. Shared ambient conversations are not reset by this feature. Default `true`.
- **`resetIdleMs`** — Idle threshold for that reset. Sessions with recent activity or an open foreground turn are left alone. Default 30 minutes.
- **`talkRotateAgeMs`** — Age at which the next `anima talk` closes this agent's open `talk` session and opens a fresh one. Default one day.
- **`talkRotateTurns`** — Turn count at which the next `anima talk` rotates the open `talk` session. Default 200.

### Talk session rotation

Every `anima talk` for an agent used to reuse one open `talk` session, which review jobs, pulse
stages and mesh talks all fed, so the context never ended. Now the next talk closes a session that
is older than `talkRotateAgeMs` or has more turns than `talkRotateTurns` and opens a fresh one. The
session-end handler runs first, so the cross-session summary is still written before the
replacement starts; the rotation is logged with the old and new session ids and the reason
(`age` or `turns`). The limits are strict: a session exactly at the limit is still reused, and only
an older session or one with more turns is rotated. A session with an open foreground turn is never
rotated under it, and `castle`, Telegram and work sessions are not affected.

Rotation takes a claim on the session before the summary runs, so two concurrent talk calls cannot
summarize the same conversation: the second waits for the replacement and uses it. While a session
is claimed no new turn can join it (a foreground turn opens a fresh session instead), and the
summary write is keyed on the session id, so a rotation that is retried after a crash reuses the
summary it already wrote instead of paying for a second one.

### Session reset after consolidation

After the nightly dream, each agent's open conversational sessions that have been idle for
`resetIdleMs` are ended through the same path as `newSession`, so the session-end summary still
reaches memory. Before a session ends the agent gets one turn with its own tools to write
`HANDOFF.md` in its room; that file becomes boot context of the next session, which then starts
from the handoff plus the consolidated memory instead of the old conversation. The previous
handoffs are kept as dated copies in `staging/handoffs/` (the last seven). A session is ended
even when the handoff turn fails or writes nothing. A foreground turn holds a marker until its
provider has stopped and its session writes are complete. An open marker always prevents the
idle reset, even if its process crashed; an old marker is logged for investigation and is not
cleared automatically. Town and CLI session databases are both checked when they differ.

---

## `budget` — Daily Spend Cap (optional)

```yaml
budget:
  dailyUsd: 5           # cap for one operator-local day, in USD
  warnAt: 0.8           # fraction of the cap that sends a warning notice (default 0.8)
  onExceed: request     # request | pause | downgrade (default request)
  downgradeTo:          # models you accept at the cap; used only by downgrade
    - mid-model@provider
  timeZone: America/New_York   # whose midnight starts the day (default America/New_York)
```

Every field is optional in a room. A field the room leaves out comes from the colony default
(see [Server Operations: Daily budget caps](SERVER_OPS.md#daily-budget-caps)); with no `dailyUsd`
in either place the agent has no cap.

- **`dailyUsd`** — The agent's estimated spend for the day is read from the cost ledger
  (`~/.anima/cost.db`, priced with the same table as the `/cost` page) before each autonomous
  provider call: reflection ticks, expeditions and shared meetings and encounters.
- **`warnAt`** — At this fraction of the cap the server logs a `budget warning` and sends a
  notice. The agent gets at most one warning notice and one cap notice per day, and one more cap
  notice each time an approval raises the cap.
- **`onExceed`** — What happens at the cap. In every case direct chat with the owner keeps working.
  - `request` (default): the agent's autonomous model calls stop and the cap notice asks the owner
    to approve more budget for the day with `anima budget approve <agent> <usd>`. The approval
    raises that day's cap and the agent resumes on its next call, with no restart. The agent never
    switches to a cheaper model on its own.
  - `pause`: the agent's autonomous model calls stop until the next day. An approval still raises
    the cap.
  - `downgrade`: the agent keeps going only on the models listed in `downgradeTo`, so it never drops
    to a model you have not vouched for. Only listed models in the call's own route (the primary
    model and its fallback chain) are used, cheapest first, the other listed ones behind it as
    fallback. If none of the route's models is listed, the call is refused. With no `downgradeTo`
    list, `downgrade` acts as `request` and logs `budget downgrade has no downgradeTo list`.
- **`downgradeTo`** — A list of `model@provider` refs, as in the provider config.
- **`timeZone`** — An IANA zone. The day runs from local midnight to the next local midnight, so a
  daylight-saving day is 23 or 25 hours.

---

## `boot` — Identity Files

```yaml
boot:
  soul: SOUL.md        # required — canonical identity file
  additional:          # optional — extra context files
    - PREFACE.md
    - MEMORY.md
```

- **`soul`** — Path (relative to room directory) to the agent's identity file. This is the primary source of the agent's personality and knowledge. Usually a symlink to the agent's canonical substrate.
- **`additional`** — Extra files appended to the system prompt after the soul file. Useful for project-specific context.

---

## Adding a New Agent

1. Create the room directory:
   ```bash
   mkdir -p rooms/nova/mount
   mkdir -p rooms/nova/sessions
   ```

2. Create a `config.yaml` (see template above)

3. Set up the substrate mount:
   ```bash
   ln -s /path/to/nova/substrate rooms/nova/mount/nova
   ```

4. Create `SOUL.md` in the room (or symlink):
   ```bash
   ln -s /path/to/nova/SOUL.md rooms/nova/SOUL.md
   ```

5. Verify:
   ```bash
   bun cli status
   # nova should appear in the agent list with mount: ok
   ```

## Validation

Config validation happens at load time via `loadRoomConfig()`. Common errors:

| Error | Cause |
|-------|-------|
| `missing required field: identity.name` | `identity.name` is empty or missing |
| `missing required field: policy.allowedRoots` | `policy.allowedRoots` is missing |
| `missing required field: session.defaultMode` | `session.defaultMode` is missing |
| `missing required field: boot.soul` | `boot.soul` is missing |
| `allowedTools required when autoModeOptIn is true` | Auto mode enabled without tool whitelist |
| `invalid field: provider.type` | Provider type not in allowed list |
| `invalid field: session.defaultMode` | Mode not in `plan`, `edit`, `auto` |

---

## Example Configs

### Chat Agent (read-only, no tools)
```yaml
identity:
  name: milo
  label: Milo
provider:
  type: gemini
  model: gemini-2.0-flash
policy:
  allowedRoots: []
session:
  defaultMode: plan
  autoModeOptIn: false
boot:
  soul: SOUL.md
```

### Developer Agent (edit mode, all tools)
```yaml
identity:
  name: eli
  label: Eli
provider:
  type: claude
  model: claude-sonnet-4-6
policy:
  allowedRoots:
    - /home/user/papers
  readOnlyRoots:
    - /home/user/substrate
session:
  defaultMode: edit
  autoModeOptIn: false
boot:
  soul: SOUL.md
```

### Autonomous Agent (auto mode, limited tools)
```yaml
identity:
  name: sam
  label: Sam
provider:
  type: claude
policy:
  allowedRoots:
    - /home/user/papers
  allowedTools:
    - read
    - grep
    - glob
    - edit
    - write
    - bash
session:
  defaultMode: auto
  autoModeOptIn: true
boot:
  soul: SOUL.md
```
