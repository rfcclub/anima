# Agent Client Protocol (ACP): adopt narrowly

> Decision for rfcclub/anima#672. ACP (the Zed project's editor-to-agent protocol, Apache-2.0)
> connects a client such as an editor to an agent that runs as a subprocess over stdio with
> JSON-RPC. It is not A2A: A2A connects agent to agent, ACP connects one client to one agent.
> This note records what the bounded prototype measured, the method-by-method mapping to an
> ANIMA room turn, and what could not be mapped.

## Decision

**Adopt narrowly, and only as a serving surface.**

- Keep A2A as the only agent-to-agent transport. ACP never carries inter-agent traffic.
- Treat ACP as a second *front door* to the same room turn that `anima talk` and the remote
  talk listener already use: one agent, chosen by configuration, one prompt per turn.
- The adapter stays off unless a flag names exactly one agent (`ANIMA_ACP_AGENT=<agent>`).
  There is no default-on path and no per-agent enablement without a separate approved intent.
- Identity and permissions are **not** re-decided for ACP. The session's agent comes from the
  flag and its room config; allowed tools come from the agent's existing `policy.allowedTools`.
  An ACP permission prompt is, by design, a *display* of the existing policy gate and never a
  replacement for it. The prototype does not yet display that gate (it has no interactive
  approval hook to display) and the adapter enforces no policy of its own.

Consuming ACP (ANIMA as an ACP client driving other harnesses) is **not adopted**. See
[Consume](#consume-anima-as-an-acp-client) for the reasons.

## Prototype

`src/acp/stdio-adapter.ts` is a throwaway stdio adapter: JSON-RPC lines in, JSON-RPC lines out,
with all room behaviour behind an `AcpHost` seam. `test/fixtures/acp-eval-agent.ts` binds it to a
process's real stdin/stdout behind `ANIMA_ACP_AGENT`, and that subprocess is what the wire tests
drive. Measured:

| Behaviour | Result |
| --- | --- |
| `initialize` | advertises protocol version `1`, `loadSession: false`, no `fs` capability |
| `session/new` | returns only a `sessionId`; the client's `cwd` is never echoed |
| `session/prompt` | streams `session/update` notifications, then one `stopReason` |
| `session/cancel` | aborts the in-flight turn; the prompt request gets `stopReason: "cancelled"` |
| `session/cancel` sent as a request (carrying an `id`) | answered with an empty result, so a client waiting for one does not hang |
| `session/cancel` for an unknown session id | silent no-op (empty result if sent as a request): cancel is a notification, and a session that is gone has nothing to cancel, unlike `session/prompt`, which has nothing to run and returns `-32602` |
| `session/cancel` while a permission prompt is pending | settles the pending prompt with `cancelled`, ends the turn, and the same session accepts the next prompt |
| a host that *rejects* after cancellation (a runner that throws on an aborted signal) | still settles the prompt as `stopReason: "cancelled"`, not `-32603`; a failure without an abort stays `-32603` with generic text |
| a host that *resolves* after cancellation (a runner that sees the abort and returns normally) | still settles the prompt as `cancelled`, never the host's own `stopReason` |
| a stdin reader that does not await a prompt | still reads the `session/cancel` line behind it (no reader deadlock) |
| `session/request_permission` | sent to the client with no default; only the client's answer to that request id settles it |
| a client rejection answering `session/request_permission` | is the turn's final outcome (`refusal`) when the host maps it that way, never read as an allow |
| a permission request that offers only denial options | the client has no allow to choose; the adapter forwards only an offered id, and the turn's outcome is the host's (`refusal`) whatever the answer |
| a permission answer naming an `optionId` the request never offered | settles as `cancelled` (a non-allow); the unoffered choice never reaches the host |
| a malformed permission answer (unknown outcome, missing `optionId`, no outcome) | settles as `cancelled`; only `selected` with an offered id is passed through |
| an *error* answer to `session/request_permission` | fails the turn (`-32603`, generic text) instead of being invented as a `cancelled` outcome |
| `fs/*`, `terminal/*`, `session/load` | answered `-32601` (method not found), params never echoed |
| `session/new` with a substrate/secrets segment in `cwd` | refused `-32602` |
| a host cancel that throws | does not break the read loop; the turn still ends |
| a host mapping an ANIMA stop reason onto ACP's union (`max_reached`, `interrupted`, `quota`, `provider_error`, `blocked`, `deadline`, `tool_fault`) | `max_turn_requests` for an exhausted turn budget or handoff deadline, `cancelled` for an interrupted turn, and `refusal` for host failures and for any value outside the union; no failure settles as a clean `end_turn` |

Four suites measure this: `__tests__/acp/stdio-subprocess.test.ts` spawns the fixture as a
subprocess and speaks newline-delimited JSON-RPC over its pipes (handshake, session, streamed
prompt, cancel, cancel-during-permission, host stop-reason mapping, and a scan of every frame for
absolute paths); `__tests__/acp/stdio-adapter.test.ts` pins the mapping and the field projection
in-process; `__tests__/acp/host-stop-reason.test.ts` pins every ANIMA-to-ACP stop-reason mapping;
`__tests__/acp/real-client-sdk.test.ts` drives the same subprocess with an unmodified external
client (below).

### Measured against a real ACP client, not a hand-written one

The external half of the wire is exercised by the protocol authors' own client implementation:
`@agentclientprotocol/sdk` 1.4.0 (Apache-2.0, Zed Industries), the reference SDK that ACP harnesses
and clients are built on, used unmodified — its schemas validate every frame, and the only code we
write is the permission-prompt answer. Run over a subprocess against the scripted fixture:

| What the reference client did | Result |
| --- | --- |
| `initialize` at protocol version `1`, then `session/new` | accepted; advertised version `1`; session id opaque (no `/`) |
| one `session/prompt` read through the SDK's `nextUpdate()` loop | `agent_message_chunk`, `tool_call`, `agent_message_chunk`, then `stopReason: "end_turn"` |
| `session/cancel` sent through the SDK while a turn runs | prompt request settles with `stopReason: "cancelled"` |
| `session/cancel` while the SDK's permission prompt handler is still pending | the pending `session/request_permission` is settled `cancelled`, the turn ends `cancelled`, and the same session accepts the next prompt |

The SDK is not a dependency of this repository, so that suite skips (visibly, in the suite name)
when the package cannot be found; it resolves the copy under the installed harness or
`ANIMA_ACP_SDK_PATH`. **Still not measured: a named editor.** No editor binary (Zed, or another ACP
client) was available here, so what remains unverified is one editor's own quirks — how it renders
tool calls, when it sends `session/cancel`, and whether it honours a declined permission. The
protocol mapping, the stdio framing and the cancellation/settlement behaviour are measured against
a real client library, not only against our own reader.

The adapter does not load the agent, does not read the substrate, does not touch the file system
and does not run a provider call itself. That is deliberate: it is enough to test the mapping
against a real client, and small enough to throw away.

## Method mapping to an ANIMA turn

The unit on the ANIMA side is one room turn: `AgentSession.run`/`runStream` over a `SessionManager`
session for one agent, with the agent's `policy` applied by `executeTool`.

| ACP method | ANIMA turn step |
| --- | --- |
| `initialize` | capability handshake only. No turn state. Reports version, and asserts the client may not use this agent's file system or terminals. |
| `authenticate` | no-op. The agent identity is the flag plus its room config; the client never supplies or changes it. |
| `session/new` | open a `SessionManager` session for the configured agent (the `talk` channel equivalent). `mcpServers` from the client are ignored: ANIMA starts none of them. The returned handle is an opaque ANIMA session id, never a path. |
| `session/prompt` | one room turn: the text blocks become the user message, `AgentSession.runStream` runs the turn, and each provider text chunk becomes an `agent_message_chunk` update. The terminal `stopReason` is `end_turn` for a normal turn; the host maps every other terminal outcome through the explicit host stop-reason mapping below. |
| `session/update` (agent → client) | provider text chunks (`agent_message_chunk`) and tool activity (`tool_call`) from the existing turn event stream. No new event source. |
| `session/cancel` | abort the `AbortSignal` the turn already accepts (`RunAgentSessionOptions.signal`), and settle any outstanding permission prompt with a `cancelled` outcome so the turn can finish. The prompt request's `stopReason` becomes `cancelled`. ACP defines this as a notification; a client that sends it as a request (with an `id`) is answered with an empty result so it does not wait forever. |
| `session/request_permission` | a display of the existing policy gate, not a second gate. Today the gate is `checkPolicy` (path and denied-pattern rules) plus `createAutoGuard`, which is an existing allowlist check over `policy.allowedTools` that appends a `tool_blocked` event; neither is an interactive approval hook. ACP therefore has nothing to *ask* in this prototype. The adapter only carries an option list the host chose and returns a choice from that list; it does not decide whether a tool runs, so a client's Allow means only what the host makes of it. Wiring the prompt to a real decision is follow-up work. |
| `fs/read_text_file`, `fs/write_text_file`, `terminal/*` | not implemented, and refused rather than advertised. ANIMA tool handlers reach the file system only through `executeTool` and the agent's policy; the client gets neither. |
| `session/load` | not implemented. Resuming an old session is a session-store concern, not a protocol concern. |

## Identity, permissions and paths

- **Identity.** A session's agent is fixed by `ANIMA_ACP_AGENT` and validated as an agent name
  (`/^[a-z0-9][a-z0-9_-]*$/`), so a client cannot address another room or pass a path where an
  agent belongs. Tested for `""`, `".agent"` and `"../agent-a"`: a path-like or empty value
  leaves ACP off rather than naming an agent. The client's `cwd` is metadata only and is never
  used to locate anything.
- **Permissions.** Allowed tools come from the agent's configured `policy.allowedTools`, checked
  by the existing `createAutoGuard` allowlist and `checkPolicy` rules. Neither is an interactive
  approval hook, so this prototype has no policy decision to forward; the permission request is
  protocol plumbing that a follow-up would wire to the gate. The adapter itself enforces no
  policy: it carries an option list from the host to the client and the client's choice back. Its
  one guarantee is about the shape of that answer, and it is tested: only `selected` with an
  `optionId` from that request's own option list is forwarded, and every other answer — an
  unoffered id, an outcome the protocol does not define, a missing `optionId` — settles as
  `cancelled`. A client therefore cannot invent an option the host did not offer. Whether an
  offered choice becomes an allow is the host's decision, not the adapter's: in the denied-tool
  test the host offers only denial options and reports `refusal` regardless of the answer, which
  is what a real gate would do at the point where it denied the call. That is a property of the
  host, and nothing here should be read as the adapter preserving policy on its own. A client
  rejection is the turn's final outcome, and an *error* answer to the permission request is
  treated as the protocol violation it is: the turn fails with a generic message instead of
  being read as a decline or an allow.
- **Paths and substrate, in both directions.** Input: the adapter refuses a `session/new` whose
  `cwd` names a protected segment (`substrate`, `secrets`, `credentials`, `providers.d`, `.ssh`,
  `.anima`, `.config`), refuses `fs/*` and `terminal/*` outright, and never echoes
  client-supplied params in an error. Tested: a `cwd` containing `substrate`, `secrets`, `.ssh` or
  `.config` is refused, and the refusal frame contains neither the path nor any of its segments,
  so the error cannot be used to confirm what exists on the host. Output: every frame is built
  from a projection, not from the host's object — `session/update` forwards only
  `agent_message_chunk` text and `tool_call` id/title/kind/status, and
  `session/request_permission` forwards only the tool-call identity and the option list, so
  a tool's input, a token or a substrate value attached to a host update has no field to
  travel in. The enumerated fields that do travel are allowlisted against ACP's own closed
  unions rather than forwarded: `kind` must be a `ToolKind`, `status` a `ToolCallStatus`, a
  permission tool-call's `kind` a `ToolKind`, and the turn's `stopReason` a `StopReason`; a host
  string outside its union is dropped, or — for `stopReason`, which must be present — settles as
  `end_turn`. Tested: a host that puts a path in `kind`, `status` or `stopReason` produces no
  frame containing it. Text that does reach the client has absolute paths replaced with `<path>`.
- **What that projection is not.** It is a bounded, best-effort filter, not a proof: it is a
  regular expression over free text plus an allowlist of fields. Text that names a path in a form
  the expression does not match, or a private value that a host puts into a `title` or a message
  chunk, can still reach the client. The follow-up must replace the regex with a projection the
  host composes (the host never hands the adapter text it has not classified), and must keep
  tests proving that fixture secrets never appear in a frame.
- **The adapter is not a policy boundary.** It constrains a permission answer to the options the
  host offered; it does not decide whether the tool runs. Enforcement stays in `executeTool` and
  the host's gate, which a follow-up must wire the prompt to before any client-facing allow means
  anything.
- **A host must translate its own stop reasons.** The adapter's `end_turn` fallback for a
  `stopReason` outside ACP's union neutralises host text; it is not a failure signal. The adapter
  cannot tell host text from a host's own failure vocabulary, so an ANIMA `StopReason`
  (`src/agents/run-checkpoint.ts`) must never be passed straight through: `quota`,
  `provider_error` and `blocked` would settle as a clean `end_turn` and tell the editor a failed
  turn completed normally. `src/acp/host-stop-reason.ts` is the explicit mapping a host must use
  (or an equivalent one): `max_reached` and `deadline` → `max_turn_requests`, `interrupted` → `cancelled`, and
  `quota` / `provider_error` / `blocked` / `tool_fault` → `refusal`, the only ACP stop reason that is not a clean
  success. Tested in-process for every ANIMA reason, and end to end through the fixture
  subprocess for the mapped wire values.

## What could not be mapped

- **Session resume / `session/load`.** ANIMA's session store is richer than ACP's notion of
  loading a session (pushes, compaction, branches). Mapping it would either leak store structure
  or lose it. Left out; a client opening a new session each time is the honest behaviour.
- **Client-provided MCP servers.** ACP lets a client pass MCP server definitions into a session.
  Accepting them would let the client extend the agent's tool set, which is a permission change
  and out of scope by the issue's constraints. Ignored.
- **Client file-system and terminal methods.** These would move execution into the editor's
  process. ANIMA's tool boundary is `executeTool` plus policy; routing it through a client would
  make the policy gate unenforceable. Refused.
- **Image, audio and embedded context prompt blocks.** The prototype drops non-text blocks. The
  mapping for multimodal prompts is not established, so `promptCapabilities` advertises none.
- **`authenticate` semantics.** ACP has an auth-method negotiation; ANIMA has no per-session
  credential for a local subprocess. It is answered as a no-op rather than pretended.

## Consume: ANIMA as an ACP client

Not adopted now. ANIMA already drives harnesses through `anima talk`, the mesh job consumer and
A2A, each of which carries ANIMA's own room semantics (memory recall, cartridges, policy). Acting
as an ACP client would add a second, narrower way to spawn a harness whose identity, tool policy
and session store are not ANIMA's, for no capability ANIMA lacks. It also inverts the trust
direction: ANIMA would be accepting a subprocess's permission prompts. Revisit only if a specific
harness exposes a capability ANIMA cannot reach any other way.

## Cost of ownership

The protocol surface that carries real value here is four methods (`initialize`, `session/new`,
`session/prompt`, `session/cancel`) plus one reverse request (`session/request_permission`). The
adapter is ~300 lines and the mapping reuses the existing turn, policy and session code instead of
reimplementing them. The recurring cost is tracking ACP's version: it is young, its schema is
still moving, and every editor integration ships its own client quirks. That is affordable only
because the adapter is opt-in per agent and can be deleted without touching room turns.

If editors stop adopting ACP, the cost of removal is the adapter file and its tests.

## Follow-up intent (if adopted further)

Ship the adapter for one agent behind `ANIMA_ACP_AGENT`, add a stdio entry point that wires
`AcpHost` to `AgentSession`/`SessionManager`, and test: session creation, a streamed prompt,
cancellation (including while a permission prompt is pending), a policy-denied tool offered only
denial options and refused whatever the client answers, and that no absolute path or substrate
content appears in any frame. Two things must be required rather than assumed: an explicit
client-facing field projection for every frame (not a regex over host text), and a run against a
named, versioned editor, since only in-process, subprocess and reference-SDK clients were measured
here. Nothing in that follow-up may change how identity or permissions are decided.
