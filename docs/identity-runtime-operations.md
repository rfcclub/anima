# Identity Runtime operations

## Authority ownership and binding

Run exactly one `IdentityRuntime` authority beside the durable continuity database. The authority is the only process that opens SQLite, a raw memory adapter, `LeaseStore`, or the privileged promotion writer. Register it under the identity it serves and expose `VersionedIdentityTransport.listen()` on a private-network address, for example `192.0.2.10`, using `/v1/identity`.

Do not bind the authority to a public address. The endpoint is reachable by its clients over a private network; the transport itself is HTTP, so rely on the private-network boundary or add a TLS-terminating proxy before any broader exposure. Tests may use `127.0.0.1` with an ephemeral port only. The API accepts `POST` JSON only and rejects any other path, version, or malformed payload.

## Authentication and credential rotation

`IDENTITY_RUNTIME_BOOTSTRAP_TOKEN` authenticates `join`. Each successful join returns a fresh lease-and-client-bound capability token; follow-up recall, non-locked remember, proposal, promotion-status, and bounded-event calls require it. Promotion uses a separate actor-bound approval credential. Keep all values in local process configuration, never in manifests or logs. Configure the endpoint through `IDENTITY_RUNTIME_ENDPOINT`.

Rotate the bootstrap token by updating the authority and every opted-in client, then restart the authority. Restarting clears in-memory capability tokens, so clients must join again. On suspected disclosure, rotate immediately and restart; do not attempt to reuse an old capability token.

Promotion additionally requires an authority-configured, actor-bound approval credential; the authority derives the approver identity from that credential and ignores request-body actor claims. A normal surface capability cannot promote. Locked scopes never use `remember`: they remain `proposal -> held -> explicit approver -> receipt`.

## Opting a surface in

Set `continuity.identityRuntime: true` for a surface to use the server projection. The ANIMA bridge joins before provider invocation and compares the server projection with the legacy prompt byte-for-byte. A mismatch fails the opted-in turn rather than silently falling back. Disabling `continuity.identityRuntime` returns the surface to the legacy prompt path, which is unchanged.

## Service tenants

A non-model installation (for example the GitHub poller) can be registered as a `service` tenant instead of a compiled model agent. A service tenant is never compiled: it receives an honestly static, empty projection (`kernelVersion` and `substrateViewVersion` are `service-static`), no read or write scopes, and no recall or remember path. Any call that would compile, remember or recall through a service tenant throws.

Admission is operator configuration, and a name alone proves nothing. Request metadata is never proof of identity: a service join also needs an **authenticated service principal** that the listener establishes from a credential. Two settings describe that boundary.

`IDENTITY_RUNTIME_SERVICE_TENANTS` holds a JSON array of explicit admissions:

```json
[{"agentId":"github-poller","principalId":"poller-principal","clientId":"poller","surfaceId":"poller","installation":{"harness":"poller","cwd":"/srv/anima/github-poller","machine":"poller-host"}}]
```

`IDENTITY_RUNTIME_SERVICE_PRINCIPALS` holds the credentials those principals authenticate with. Tokens stay in process configuration and are never logged or returned:

```json
[{"principalId":"poller-principal","token":"..."}]
```

- Absent or blank means no service is registered, so deploying the code admits nothing by itself.
- A bare name, a non-array value, a duplicate principal, or an entry missing `principalId`, `clientId`, `surfaceId` or any installation field fails startup instead of silently admitting nothing.
- **Migrating service tenant configuration:** this setting used to be a comma-separated list of names, and a bare name is no longer an admission. Before restarting the authority, replace it with the JSON array above, including `principalId`, `clientId`, `surfaceId` and the exact installation, and register the matching principal in `IDENTITY_RUNTIME_SERVICE_PRINCIPALS`. A leftover old value is a startup failure that refuses the *whole* listener, agent traffic included, so validate the setting first (`bun -e 'console.log(JSON.parse(process.env.IDENTITY_RUNTIME_SERVICE_TENANTS ?? "[]"))'` with the value exported) rather than discovering it during a restart. An entry without `surfaceId` is likewise a startup failure, never a service admitted with a wildcard surface.
- **Mesh trust class:** Colony Mesh takes a sender's class only from the signed `mesh:enroll` grant. Agent tenants always enroll with `senderClass: "colony-agent"`. A service tenant enrolls as `external` (no claim) unless its entry here sets `"senderClass":"colony-agent"`, for example `{"agentId":"github-poller", ..., "senderClass":"colony-agent"}`. No other value is accepted: any other value, including a non-string, fails startup. A request body can never set or raise the class, and `mesh:list` and `mesh:send` grants never carry it.
- A service `agentId` may not reuse a roster agent name; that is a refusal, never an override that turns a compiled agent into a service.
- A service tenant whose `principalId` has no configured token fails startup, so a service can never be registered without a boundary that authenticates it.

The boundary authenticates a bearer credential and reports the matching service principal to the runtime; the request body cannot supply or override it. A service join is therefore admitted only when it arrives with the authenticated principal configured for that tenant **and** its `clientId`, its `surfaceId` and installation `harness`, `cwd` and `machine` match exactly. A request with no credential, a credential belonging to another principal, another client, another surface, a different installation, or no stated installation is refused before a lease, session or Mesh enrollment exists. The tuple is an additional constraint, never the proof.

## Transport confidentiality for service admission

A service principal's bearer credential **is** its identity: anyone who reads it off the wire can replay it and receive that service's session, lease and Mesh enrollment. In-process tests do not establish transport confidentiality, so the listener enforces it at start:

- `IDENTITY_RUNTIME_TLS_CERT_FILE` and `IDENTITY_RUNTIME_TLS_KEY_FILE` are set together or not at all. A half-configured pair, an unreadable file, or empty material fails startup instead of silently downgrading to plaintext. Both files make the listener serve `https` and the startup log names that scheme.
- When service principals are configured, the listener refuses to bind a plaintext routable address (for example `0.0.0.0` or a private-network IP) before it opens a socket. Either configure TLS material or bind loopback (`127.0.0.1`), which never puts the credential on a network.
- Such a listener also stops defaulting to `0.0.0.0`: with no `IDENTITY_RUNTIME_HOST` it binds `127.0.0.1`, and an operator who wants a routable address names it explicitly along with the TLS material.
- A boundary that authenticates no bearer credential is unchanged: it keeps the historical `0.0.0.0` default and relies on private-network placement, and a service join through it is still refused because it establishes no caller.

A TLS-terminating proxy in front of the listener is an equivalent deployment only if the hop from the proxy to the listener is itself trusted and the listener is not additionally exposed; the listener cannot verify that, so a routable plaintext bind is always a startup failure rather than a documented option. The poller's own admission, provisioning and restart remain separately authorized operator steps.

A service principal is scoped to service tenants only: presenting it on an agent tenant is refused, so a service credential can never borrow a model identity. A service therefore holds only its own authenticated Mesh session; it gains no model-agent memory or identity. The admitted `surfaceId` is part of the binding and decides the Mesh instance id, so one service credential enrolls exactly one installation and cannot mint a second by naming another surface; a second installation would need its own admission. The default listener still relies on private-network placement for agent traffic; it does not authenticate agent callers, so it reports them as unauthenticated and a service join through it is refused.

## Observability and recovery

Inspect only bounded event metadata: projection id, state hash, lease id, source client, outcome, and timestamps. Event records deliberately exclude prompts, recalled memories, proposal content, database paths, and capability tokens. Events returned to a client are restricted to that client's active lease.

Runtime state revisions and idempotency records are persisted in the continuity SQLite database. Mutations are serialized per identity; a client whose state hash is stale must join again. A crash while a mutation is pending fails new joins closed with a recovery-required diagnostic rather than accepting ambiguous state. Inspect and reconcile the pending mutation against the durable store before clearing it; never simply resume writes.

To verify an installation, bind a test identity to a private-network address, join once from a remote client, verify the projection has no database path, submit a locked proposal and confirm it is held, then confirm a direct locked `remember` is rejected. Record only non-sensitive status, lease, and projection identifiers.

## Core identity watcher: native delivery support

`startCoreIdentityWatcher` (`src/identity-runtime/core-identity-watcher.ts`) uses `node:fs` `watch` on the five identity source files and debounces a compile. Callback delivery, debounce, compile completion and close are separate steps. The always-run contract tests in `__tests__/identity-runtime/` cover them with synthetic subscriptions. They do not prove that the OS delivers events.

| Host / runtime | Status |
| --- | --- |
| macOS, Bun 1.3.14 and 1.4.4 | UNVERIFIED. Native tests are skipped unless `ANIMA_TEST_OS_WATCH=1`. |
| Linux, Bun 1.3.14 and 1.4.4 | Native tests run by default. No result recorded in this repo for other hosts. |
| Other hosts | Not assessed. |

Observed on macOS with Bun 1.3.14 (issue #188): one host saw native callbacks stay at zero while stat polling saw the writes, and close did not return in time. Another run of the opt-in tests on the same Bun version passed 4 of 5 times and failed once. The cause is not identified, so automatic rebuild of core identity on macOS is unverified, not proven broken.

Operator guidance on macOS: after editing `SOUL.md` or any `codex-one/` source file, check that the cache under `ELI_IDENTITY_CACHE_DIR` changed. If it did not, restart the service to rebuild.

Open limitation: the opt-in quarantine stays until native evidence from an owned fixture root shows delivery, debounce, compile and close on a documented host. A polling backend or a Bun upgrade is a candidate to assess, not a decision.
