# Cryptographic inventory, threat model and migration plan (rfcclub/anima#768)

This is the evidence-backed picture of the cryptography in this repository, taken **before** any algorithm
change. It records what each call site does, what it protects, where its key comes from and who owns it, then
threat-models the ways the current design can be defeated. No production algorithm changes are made here.

The machine-checked half is [`docs/security/crypto-inventory.json`](crypto-inventory.json) — one entry per
crypto use, grouped by **file + enclosing symbol + API**, with its algorithm, purpose, key source, lifetime,
trust boundary, retention, external constraints, rotation story, owner, impact, urgency and explicit unknowns.
The scanner that keeps it honest is [`scripts/crypto-inventory.ts`](../../scripts/crypto-inventory.ts):

```sh
bun scripts/crypto-inventory.ts          # report: uses, findings, coverage
bun scripts/crypto-inventory.ts --check  # exit 1 when a use is unclassified or a truncation is undeclared
bun run crypto:check                     # same command, as a package script
```

The check fails closed. A `createHash`/`createHmac`/`createSign`/`randomBytes`/`randomUUID`/
`timingSafeEqual`/`getRandomValues` **use inside a symbol the catalog does not name for that file and API** is an
error, and so is a digest truncated below 64 bits whose intended role is not declared. Exit code 2 means the
check could not run and must never be read as "covered". Findings print a file, a line and a redacted snippet:
never a key, a token or a stored digest.

At the time of writing the scanner sees **139 uses in 123 symbol groups across 78 files, all 139 classified by 114
entries**; the majority are low-impact random identifiers. Two groups — `issueDigest` and `issueDigest12` — are
the truncated approval gate described below, and they stay visible as warnings on every run.

### What this check does and does not prove

Identification is deliberately **syntactic and heuristic**: the scanner resolves the names a file binds from
`node:crypto` in every form that puts the API in scope — named and aliased imports (`{ createHash as hashOf }`),
a default import (`import crypto from "node:crypto"`, whose value is the namespace object), `import * as crypto`,
`require(..)` as a namespace or destructured (`const crypto = require(..)`, `const { createHash } = require(..)`),
and dynamic destructuring — masks comments, string literals and regex literals so a mention is not a use, and
labels each use with the **nearest named enclosing declaration** (`Class.method`, `function`, a `const` arrow, or
`<module>`) by brace matching over the masked source. A declaration statement itself *binds* a name rather than
using it, so only that statement's own span is blanked: a call written on the same line as its import
(`import { createHash } from "node:crypto"; createHash("sha256");`) is still counted. A template interpolation
`${ ... }` is scanned as code and the braces it opens are counted, so an object literal or block inside it does
not end the interpolation early and swallow the code after it. Whether a `/` opens a regex literal or divides is
decided from the token before it: after a value (`x`, `)`, `]`, a closing quote or a `:`) it divides, after an
operator, `(`, `,` or a keyword that expects an expression (`return`) it opens a literal, and a literal that does
not close on its line is treated as a division. This is a heuristic, and the error runs in the *visible*
direction: a literal used where the rule expects a value (`if (x) /re/.test(y)`, a literal after `)`, or one
written straight after a `:`) is read as a division, so its body is not masked and a name inside it is reported
as an unclassified use — a false finding a reviewer dismisses, never a silently skipped call. The reverse
(masking real code as a pattern) would leave the catalog entry for that symbol with no matching site, which
surfaces as a `stale-entry` warning on the same run. That means:

- A **new use in a new function, method or class** is a separate site and must be classified. Two uses of one API
  inside *the same* symbol share one identity: a second `createHash` added to a function the catalog already
  classifies is **not** separately reported. This is a known limit, not full call-site coverage. It is a review
  aid that fails closed on new symbols; a human reviewer still reads the diff of a changed crypto symbol.
- Symbol labels are inferred from syntax. An unusual declaration (a multi-line signature with a type predicate, a
  decorator, a declaration split across a template) can be mislabelled, which would show up as an `unclassified`
  error or a `stale-entry` warning on the next run — never as silent coverage.
- The scanner reads only source text. It does not follow values, data flow or types, and it does not read keys,
  tokens or digests; a finding carries a file, a line and a redacted snippet only.

The check runs in two layers, and they are distinct:

1. **`bun test`** runs `__tests__/scripts/crypto-inventory.test.ts`, which both exercises the scanner on synthetic
   fixtures and rebuilds the report over the real tree (so CI's existing `bun test` step fails on a new site).
2. **`bun run crypto:check`** is the same check as a standalone command for local use and review. It is *not* a
   separate step in `.github/workflows/ci.yml`: the tree check is covered by the `bun test` step the workflow
   already runs, through the repository test above. A dedicated step would only make the gate visible as its own
   red check, not add coverage.

## How to read this inventory

Four kinds of thing use a hash or a random value here, and conflating them is how a correlation id quietly
becomes an authorization check. Every entry declares one:

| Category | What it is | May it gate anything? |
| --- | --- | --- |
| `asymmetric-signature`, `signature-verification` | RS256 App JWTs, Ed25519 Mesh grants, Ed25519 receipt inspection | Yes — that is its job |
| `symmetric-mac` | HMAC-SHA-256 over the web-chat bridge RPC | Yes, between two co-located processes |
| `random-credential` | Bearer tokens and CSRF secrets from the CSPRNG | Yes, as a bearer capability |
| `constant-time-comparison` | `timingSafeEqual` over digests of the above | It is the comparison, not the credential |
| `integrity-digest`, `non-security-hash` | Full SHA-256 over content, files, chains | As a change detector / integrity check |
| `random-correlation` | `randomUUID` identifiers | **No.** An identifier is not evidence |

There is no symmetric encryption anywhere in this repository (`createCipheriv`/`createDecipheriv`,
`scrypt`, `pbkdf2` and `hkdf` are never called), and there is no password storage, so "harvest now, decrypt
later" currently has no ciphertext to attack inside ANIMA. The secrets that exist are bearer tokens, and their
exposure risk is ordinary token theft, not future decryption. That is a fact about today's tree, not a
guarantee about the future: the scanner errors on a new cipher call site until it is classified.

## The security-relevant sites

### Asymmetric

| Site | Algorithm | Key source | Lifetime | Trust boundary | Rotation |
| --- | --- | --- | --- | --- | --- |
| `src/tools/github-app.ts` `signAppJwt` | RS256 (RSASSA-PKCS1-v1_5 + SHA-256) | `~/.anima/secrets/<slug>.*.private-key.pem`, read per call, newest name wins | JWT 9 min (`iat-60`, `exp+540`); installation token ≤ 1 h, cached in memory | GitHub verifies; the key is the App's whole authority over `rfcclub` repositories | Drop a newer `<slug>.*.private-key.pem`; GitHub allows several keys per App |
| `packages/identity-runtime/src/mesh-enrollment.ts` `signMeshGrant` | EdDSA (Ed25519) JWT | `IDENTITY_RUNTIME_MESH_KEY_FILE`, PEM, must be mode 0600 and must be Ed25519 | 60 s grant, capped by the join's `notAfter` | colony-mesh verifies with the issuer public key | Replace key file + `kid`; Mesh must trust the new public key first |
| `src/review-loop/issue-signature.ts` | Ed25519 verification + SHA-256 of envelope/payload/key | caller-supplied 32-byte public key, nothing stored | per call | Proves signature math only — it reports `authority: 'unproven'` | Not applicable: custody and revocation are outside this module |

### The post-quantum experiment's uses are classified, not adopted

`src/experiments/pq` (anima #771) signs and verifies synthetic envelopes with Ed25519 and ML-DSA through the same
platform provider, and its 18 uses are classified in the inventory under `pq-schemes-*` and
`pq-envelope-payload-sha256` (`owner: src/experiments/pq (isolated experiment, not production, #771)`). They are
listed there so a new use in that directory still fails the check, not because anything trusts them: the experiment
holds no production key material, reads no credential and is imported by nothing in the runtime, and the keys it
uses are synthetic, generated in-process and thrown away with the process. The tables above therefore stay the
production surface.

### GitHub RS256 is an interoperability constraint, not a preference

GitHub App JWTs must be signed with RS256; GitHub does not accept ES256 or EdDSA for App authentication. The
RSA key is therefore not a legacy choice that can be swapped for something "more modern" — replacing it
would simply stop the `anima_github` tool from authenticating. RSA is also not known-broken here: the risk is
key custody and the 2048-bit minimum, not the primitive. Concretely, this ticket does **not** schedule any
change to RS256, and the migration plan below deliberately lists only key hygiene around it. The same applies
to the Mesh grant: EdDSA is chosen because colony-mesh verifies it, and the algorithm is part of a cross-repo
HTTP contract, not a local decision.

### Symmetric and bearer credentials

| Site | Algorithm | Key source | Lifetime | Trust boundary |
| --- | --- | --- | --- | --- |
| `src/web-chat/ipc.ts` | HMAC-SHA-256 over `time\nnonce\nbody`, 128-bit nonce, 30 s window, nonce replay set (1024 max) | 32 random bytes minted by `src/web-chat/host.ts` and handed over an inherited pipe (fd 3) | child process lifetime | console ↔ bridge worker, same user, same host, Unix socket |
| `src/work/broker.ts` | SHA-256 of the token, then `timingSafeEqual` | session capability in memory | session lifetime | host broker ↔ session tools (the untrusted side) |
| `src/work/gateway.ts` | 32 random bytes base64url bearer, `timingSafeEqual` | `crypto.getRandomValues`, in memory | session lifetime | loopback model gateway ↔ external task worker |
| `src/web-chat/console-auth.ts` | 32 random bytes base64url session id + CSRF, `timingSafeEqual`, 1 h TTL | CSPRNG, in memory | 1 h | operator console HTTP surface |
| `src/remote-talk/handler.ts` | SHA-256 of the presented token vs. stored `tokenSha256`, `timingSafeEqual`, expiry check | `~/.anima/secrets/remote-talk.json` holds only digests | grant `expiresAt` | VPN-reachable listener ↔ remote caller |
| `src/services/abel-mem.ts` | `crypto.randomUUID()` reused as a shared bearer token | process environment (`BEARER_2B_TOKEN`) | process lifetime | 2B memory service ↔ its clients |
| `packages/identity-runtime/src/transport.ts` | `randomUUID()` per-session capability token, `!==` comparison | `node:crypto` CSPRNG, in memory | the joined lease | Tailscale-reachable listener ↔ a joined client |

The bridge is the strongest of these: a high-entropy key that never touches disk, a replay window, and a
constant-time comparison. The remote-talk listener is the weakest: it is reachable over the VPN, has no rate
limit and no per-grant accounting, and a leaked token stays valid until `expiresAt` (documented as unknowns in
its entry). `abel-mem` uses a UUID (122 bits) as a bearer token shared by three instances and kept in an
environment variable — adequate entropy, weak custody. Identity-runtime's per-session capability token is the
same shape of decision (a UUID as a bearer credential) reached from the other side: it is minted per join and
kept only in memory, so custody is better, but the comparison is not constant-time and a captured token is
replayable until its lease ends.

### Truncated digests: `issueDigest12`

`src/work/approval.ts` computes the first 12 hex characters (48 bits) of the SHA-256 of the issue body, and
`src/mesh-jobs/pipeline.ts` builds the same digest into the `w<10 hex>.<12 hex>` work reference that colony-mesh
carries. The consumer then gates a work on it:

```
src/work/consumer.ts:  store.observeApproval(work.workId, issueDigest12(issue.body))
src/work/store.ts:     if (w.approvedDigest !== currentDigest) blockIfOpen(workId, "approval changed")
src/work/retry-revise.ts: if (issueDigest12(issue.body) !== work.approvedDigest.slice(0, 12)) refuse
```

**Is it an adversarial integrity boundary?** Not by design, but it is *relied on* as one in a narrow sense.
Its stated purpose is a change detector: "did the issue body change since approval?" For an honest operator
editing their own issue it works exactly. But it is also the only thing standing between an approved work and a
*different* issue body that still matches, and 48 bits is findable: a second-preimage search over 2^48 SHA-256
evaluations is within reach of a determined attacker with GPUs, and — more cheaply — the approver's own
approval comment is keyed to a **12-hex revision** of title+body (`src/tools/review-budget.ts`
`intentRevision`), so the binding is 48 bits at both ends. Anyone who can write an issue body can craft a
variant that preserves the digest and keeps an approval alive; they do not need to break SHA-256, only to
search its truncated output.

So: it is a **change detector used as a gate**, and the honest classification in the catalog is
`truncatedDigest: "approval-binding"` with impact `high` and urgency `P1`. It is not silently accepted — the
scanner warns on it on every run, which is the point of the extra role and the extra finding.

**Proposed remediation (not done in this ticket).** Widen the binding instead of trusting the prefix:

1. Record the **full** 64-hex digest on the `Work` and compare full values. `src/work/store.ts` already accepts
   `^[0-9a-f]{12,64}$`, so the store can hold it today; the change is to compute and compare the full value.
2. Keep the 12-hex prefix **only** as the human- and protocol-facing handle inside the mesh `workRef`, and treat
   it as a correlation id that never authorizes anything on its own.
3. Make the job carry both: `workRef = w<id>.<12 hex>` for the queue, plus the full digest inside the job payload
   that the consumer compares. The consumer must refuse when the full digest is absent.
4. This needs a coordinated change with colony-mesh (it emits `workRef`), so it is a cross-repo migration — see
   below. Until then, defence in depth is the existing rule that the approval is re-read from GitHub at run
   time (`consumer.ts` looks the issue up and re-derives the digest) and that a changed digest blocks the work
   rather than silently continuing.

`intentRevision` uses the same 48-bit truncation but only for duplicate-verdict detection within one review
turn; a collision there suppresses or allows a comment, it does not authorize work. It is declared
`change-detector` and needs no change.

## Threat model

### Forgery

- *Approval forgery via digest collision.* 48 bits, see above. Highest-impact finding in this inventory
  (`P1`). Mitigation now: re-read at run time and block on any change. Remediation: full digest.
- *Bearer-token forgery.* Every bearer token in the tree is 122–256 bits from the CSPRNG. Forging is not the
  risk; theft is. Comparisons are constant-time over equal-length buffers everywhere except the identity-runtime
  transport's per-session capability token, which is a plain string `!==` (recorded below and in its entry).
- *Mesh grant forgery.* Ed25519 with a mode-0600 key file whose type is checked. The residual risk is who holds
  the issuer key and whether Mesh pins the `kid` (both recorded as unknowns).
- *GitHub App JWT forgery.* Requires the App private key. The repository never reads it into a log or a commit;
  `readKeyPem` reads it per call.

### Replay

- The bridge RPC is the only surface with explicit replay defence: nonce set plus a 30 s timestamp window plus
  a 1024-entry cap that returns `429` instead of growing. Good.
- The identity-runtime transport admits a per-session capability token for every non-`join`/non-`promote`
  operation, and that token is replayable for the life of the lease (documented as an unknown in its entry and
  as a P2 item in the migration plan).
- The model gateway, broker and console are bearer-token surfaces without nonces: replaying a captured request
  inside its validity window is possible if the token is captured. Impact is bounded by the token's scope
  (one session, one loopback listener, 1 h console session).
- The remote-talk listener accepts the same token repeatedly until `expiresAt`; replay within the grant window
  is indistinguishable from a legitimate second turn. Documented as an unknown/limitation, not fixed here.

### Downgrade

There is no negotiated algorithm anywhere in this tree: App JWTs are always RS256, Mesh grants always EdDSA,
the bridge always HMAC-SHA-256. The only "downgrade" surfaces are the truncated digests (where a shorter value is
compared instead of the full one) and `duplicateMatch`/`normalized` style accommodations, which do not touch
cryptography. No action.

### Key compromise

- *GitHub App key.* Full repository authority until GitHub's key is revoked. Rotation is "add a newer key file
  and remove the old key in GitHub"; nothing in the repository limits the blast radius, so custody and the
  timing of revocation are the control.
- *Mesh issuer key.* Full Mesh admission until the issuer public key is distrusted. Cross-repo.
- *Process-lifetime tokens* (bridge key, gateway token, console secret, 2B bearer) die with the process, except
  `BEARER_2B_TOKEN`, which is persisted in the environment and shared across three instances: rotating it means
  restarting all three, and there is no revocation of an in-flight value.

### Harvest now, decrypt later

Nothing in this repository stores or transports symmetric ciphertext, so there is no long-lived ciphertext to
harvest. Traffic is protected by the transport (see below), not by a stored cipher. This section is deliberately
short *because* of that fact, and the scanner exists so that a future `createCipheriv` call site turns into a
review item rather than an unnoticed new ciphertext store.

### Truncated digest misuse

Covered above. The scanner enforces that any digest truncated below 64 bits declares whether it is a
`change-detector`, a `correlation` id, or an `approval-binding` (i.e. needs work). A use that truncates a
digest without declaring a role is an error, and an `approval-binding` prints a warning naming its real width in
bits.

The width is **measured from the digest operation's own statement and encoding**, not assumed: `.digest("hex")`
keeps 4 bits per character, `.digest("base64")`/`"base64url"` keep 6, and a no-argument `.digest()` returns a
`Buffer` whose `.slice(0, n)` keeps 8 bits per byte. The `.slice(0, n)` must be chained directly onto that digest
value, so an unrelated `slice` nearby is not mistaken for a truncation — but the chain may break across lines
(`.digest("hex")` then a newline then `.slice(0, 12)`, or a multi-line `.digest(...)` argument list) and a comment
may sit between the digest call and its `.slice` (the structure is located on the masked text), and the statement
is read to its own terminating `;` rather than to a fixed small line window, so a long call chain does not hide a
truncation. Because the same masking applies, a `.slice(0, n)` written inside a string, a template literal or a
comment after the digest is not read as the digest's own shortening. Where the encoding or the chaining cannot be
read reliably the scanner reports the case rather than inventing a width.

### Correlation identifiers vs. authorization evidence

`randomUUID` is used in 56 symbols. Almost all of them are `random-correlation`, low impact, and are never
evidence of anything: ids for neurons, garden events, Mesh messages, review attempts, conversations, provider
calls, leases. The catalog says so explicitly so that no future change promotes one to a check by accident.

The exception is `VersionedIdentityTransport.join` (`packages/identity-runtime/src/transport.ts`): there the UUID
is the **per-session capability token** — join returns it and every later `recall`/`remember`/`propose`/`events`
call presents it in place of the transport's static token, and `handle()` admits the caller on it. A value that
admits a caller is a bearer credential, not an identifier, so that entry is `random-credential` (impact high,
urgency P2) even though its entropy is a UUID. Two consequences follow: the comparison is a plain `!==` rather
than a constant-time one, and a capability token can be replayed for the life of its lease. Callers cannot get
away with treating the `randomUUID` category as uniformly harmless. `Math.random`
also appears in the OpenAI/Anthropic-compatible proxy response ids — those are wire-format identifiers, not
security values, and they are outside the `node:crypto` scan by design; converting them to `crypto.randomUUID`
is cosmetic and is not scheduled.

## Transport and termination (outside this repository)

ANIMA does not terminate TLS. Every listener is plain HTTP or a Unix socket, and the trust comes from how it is
reached:

| Listener | Bind | Protection |
| --- | --- | --- |
| `src/core-http.ts`, `src/ui/app/server.ts` | localhost / LAN as configured | operator's network |
| `src/work/gateway.ts` | `127.0.0.1` | loopback + bearer token |
| `src/web-chat/ipc.ts` | Unix socket in a 0700 directory, 0600 files | filesystem ownership + HMAC |
| `src/work/broker.ts` | Unix socket | filesystem ownership + session token |
| `src/remote-talk/listener.ts` | explicit host, **wildcard refused** | VPN (Tailscale/analogous) + bearer token |
| `packages/identity-runtime/src/transport.ts` | Tailscale address in production, loopback in tests | Tailscale + bearer token, per-session capability |
| `packages/bruno-runtime`, `packages/eli-runtime`, `packages/identity-runtime/tenant-http.ts` | local HTTP | loopback |

Deployment is `rsync`/`ssh` (`scripts/deploy.sh`, `scripts/install.sh`) onto the runtime host; there is no
in-repo TLS, no certificate management and no SSH key material in the tree — by design, since none of that may
be committed. **The transport security of these surfaces is therefore an external dependency**: whoever operates
the host must keep the VPN up, keep the loopback assumption true, and keep the socket directories private. That
is recorded per entry in `externalConstraints` rather than assumed.

Identity-runtime additionally talks to Colony Mesh over HTTP (`IDENTITY_RUNTIME_MESH_URL`), authenticated by the
Ed25519 grant described above; the transport there is the operator's too.

## Agora, Colony Mesh, backups and dependencies

- **Agora** (`src/agora/`) is an in-process event/task dispatcher with no cryptography of its own: it holds no
  keys, signs nothing and encrypts nothing. Its trust boundary is the process it runs in.
- **Colony Mesh** appears twice: as the verifier of Mesh grants (`packages/identity-runtime`), and as the source
  of the `workRef` format that carries `issueDigest12` (`src/mesh-jobs/pipeline.ts`). Both are cross-repo
  contracts — ANIMA deliberately does not import colony-mesh code, it matches the documented HTTP/format shape.
  The `colony-mesh` dependency is pinned to a git SHA in `package.json`, so a Mesh change is a deliberate
  dependency bump.
- **Backup/export** stores digests only: `src/work/quarantine.ts` records `sha256` fingerprints of captured
  files, and memory export/import (`packages/openclaw-anima-adapter`) writes content with no added crypto. No
  exported artefact carries key material.
- **Dependency ownership**: `node:crypto` (platform, updates with Bun/Node), `colony-mesh` (pinned git
  dependency, owned by the Mesh repository), the GitHub App keys (owned by the App's org administrators), the
  Mesh issuer key (owned by whoever operates identity-runtime). No third-party crypto library is imported —
  no `tweetnacl`, no `node-forge`, no JWT library: every signature and MAC here is assembled from `node:crypto`
  primitives directly.

## Prioritized migration plan

Ordered by impact and urgency, and deliberately small. **No item here is implemented in #768.**

**P1 — the truncated approval binding (cross-repo, colony-mesh + anima).**
1. Store and compare the full 64-hex issue digest on `Work`; keep the 12-hex prefix only inside `workRef`.
2. Extend the mesh job payload with the full digest and refuse a job that lacks it.
3. Owner: `src/work` (anima) with colony-mesh for the job shape. Sequence: Mesh emits the full digest → anima
   compares it → prefix becomes a handle. Test: a crafted body with a colliding prefix must be refused.

**P2 — credential custody and revocation.**
4. `abel-mem`: replace the UUID-as-bearer-token with 32 CSPRNG bytes and make rotation possible without a
   three-instance restart; stop persisting it in a shared environment variable.
5. `remote-talk`: add a per-grant request budget and a way to revoke one grant without restarting the listener;
   record who mints the tokens. Owner: `src/remote-talk`.
6. GitHub App keys: document the holder, the rotation date and the revocation procedure; add a second key and
   rotate on a schedule. No code change to RS256 — it is GitHub's interoperability constraint.
7. Mesh issuer key: document who holds it, how Mesh pins the `kid`, and the rotation order. Owner:
   `packages/identity-runtime` with colony-mesh.
8. Identity-runtime transport: the per-session capability token is a UUID used as a bearer credential with a
   plain `!==` comparison and no per-token revocation. Mint 32 CSPRNG bytes instead, compare with
   `timingSafeEqual` and add a way to expire one lease's token. Owner: `packages/identity-runtime`. No wire
   change: the token is opaque to the client — only its entropy and its comparison change.

**P3 — hygiene, no algorithm change.**
9. Keep the inventory check wired into review (`bun run crypto:check`); a new call site without an entry is a
   red build.
10. Fill the remaining unknowns recorded in the catalog (transport operators, token minting, key custody dates).
11. Optional and cosmetic: move the proxy response ids off `Math.random` — not a security value.

**Explicitly not planned:** replacing RS256 with EdDSA (GitHub does not accept it), replacing Ed25519 with
anything else (Mesh verifies it), rehashing SHA-256 to "something stronger" (nothing here is broken by
SHA-256; the problem with `issueDigest12` is the truncation, not the hash), and introducing TLS inside the
repository (termination belongs to the operator's VPN/host).

## Reviewing a new crypto call site

The rule the scanner enforces, and the rule for a human reviewer:

- A new `node:crypto` call site must add a catalog entry with all required fields. Running
  `bun run crypto:check` fails otherwise.
- Say which of the categories it is. An identifier is `random-correlation` and may not authorize anything; a
  digest used as a gate is `approval-binding` and will be flagged until it is full-length or signed.
- Record the key source and lifetime honestly, and list what you do not know in `unknowns` — an empty
  `unknowns` array is a claim that nothing is unknown, not a formality.
- Never paste a key, a token or a stored digest into the catalog or into a finding; the scanner redacts
  evidence, and the repository is public.
