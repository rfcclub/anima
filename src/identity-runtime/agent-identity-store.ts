import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  AGENT_ID_PATTERN,
  KEY_ALGORITHMS,
  KEY_ID_PATTERN,
  KEY_PURPOSES,
  authorizeKey,
  canTransitionKey,
  type AgentIdentityKey,
  type AgentIdentityRecord,
  type KeyAuthority,
  type KeyAuthorityRefusal,
  type KeyPurpose,
  type KeyState,
  type RevocationReason,
} from "./contract/agent-identity.ts";

/**
 * Durable lifecycle for stable agent identities and their replaceable keys.
 *
 * Every mutation runs through one SQLite transaction that also appends the audit
 * event, so a reader never sees a half-applied transition. An operation id makes
 * a retried request idempotent: the recorded result is replayed, never re-applied.
 * A row left `pending` by a crash is visible to an operator tool and can be
 * abandoned before the same operation is retried.
 *
 * The store only ever holds public keys. Private material stays in the operator's
 * secret storage and is never passed in or returned here.
 */

/** One operator-configured trust anchor vouching for an enrollment, rotation or recovery. */
export interface TrustAnchorGrant {
  anchorId: string;
  /** Opaque proof verified by `verifyAuthorization`; never stored or logged. */
  proof: string;
  /** `unavailable` makes the caller fail closed instead of trusting a possibly stale anchor set. */
  trustState?: "available" | "unavailable";
}

export type Authorization =
  | { kind: "trust-anchor"; anchorId: string; proof: string; trustState?: "available" | "unavailable" }
  | { kind: "key-signature"; keyId: string };

export interface AgentIdentityStoreOptions {
  dbPath: string;
  /** Fixed at construction: the public surface offers no way to add or replace an anchor. */
  trustAnchors: readonly string[];
  verifyAuthorization: (grant: TrustAnchorGrant) => boolean;
  now?: () => number;
}

export type IdentityFailureReason =
  | "invalid-identity"
  | "invalid-key-id"
  | "invalid-public-key"
  | "invalid-purpose"
  | "invalid-overlap"
  | "identity-exists"
  | "unknown-agent"
  | "unknown-key"
  | "key-belongs-to-another-agent"
  | "duplicate-key"
  | "unauthorized-enrollment"
  | "unauthorized-rotation"
  | "unauthorized-revocation"
  | "unauthorized-recovery"
  | "requires-independent-authorization"
  | "already-revoked"
  | "stale-revision"
  | "concurrent-rotation"
  | "operation-replay-mismatch"
  | "operation-pending"
  | "interrupted"
  | "trust-unavailable";

export type IdentityResult =
  | { ok: true; agentId: string; keyId: string; version: number; state: KeyState }
  | { ok: false; reason: IdentityFailureReason };

export interface EnrollInput {
  operationId: string;
  agentId: string;
  keyId: string;
  purpose: KeyPurpose;
  publicKey: string;
  notBefore: number;
  notAfter?: number | null;
  authorization: TrustAnchorGrant | null;
}

export interface RotateInput {
  operationId: string;
  agentId: string;
  keyId: string;
  publicKey: string;
  notBefore: number;
  /** How long the rotated-out key keeps authorizing after the new key starts. */
  overlapMs: number;
  reason: RotationReason;
  authorization: TrustAnchorGrant | null;
  expectedRevision?: number;
  /** Test-only seam: throws after the state writes so a rollback and recovery can be exercised. */
  faultAfterStateWrite?: boolean;
}

export interface RevokeInput {
  operationId: string;
  agentId: string;
  keyId: string;
  reason: Exclude<RevocationReason, "rotation">;
  authorization: TrustAnchorGrant | null;
  expectedRevision?: number;
}

export interface RecoverInput {
  operationId: string;
  agentId: string;
  compromisedKeyId: string;
  keyId: string;
  publicKey: string;
  notBefore?: number;
  reason: "compromise";
  authorization: Authorization;
}

export type RotationReason = "rotation" | "host-migration";

export type AuthorizeInput = {
  agentId: string;
  keyId: string;
  purpose: KeyPurpose;
  at: number;
  /** A caller's cached view: a mismatch is refused instead of trusting the cache. */
  cachedRevision?: number;
  trustState?: "available" | "unavailable";
};

export type IdentityAuditEvent = {
  id: string;
  kind: AuditEventKind;
  agentId: string;
  keyId: string | null;
  at: number;
  detail: Record<string, string | number | null>;
};

export type AuditEventKind =
  | "identity_created"
  | "key_enrolled"
  | "key_rotated"
  | "key_retired"
  | "key_revoked"
  | "compromise_recovered";

/** Metadata safe to export or log: public halves only, no store paths or proofs. */
export type ExportedIdentityMetadata = {
  agentId: string;
  createdAt: number;
  revision: number;
  keys: Array<{
    keyId: string;
    version: number;
    purpose: KeyPurpose;
    algorithm: string;
    publicKey: string;
    trustAnchorId: string;
    state: KeyState;
    notBefore: number;
    notAfter: number | null;
  }>;
};

class FaultInjected extends Error {}

const PUBLIC_KEY_BYTES = 32;

function encodePublicKey(raw: Buffer): string {
  return raw.toString("base64url");
}

function decodePublicKey(value: string): Buffer | null {
  if (typeof value !== "string" || value.length !== 43 || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const raw = Buffer.from(value, "base64url");
  if (raw.length !== PUBLIC_KEY_BYTES) return null;
  return encodePublicKey(raw) === value ? raw : null;
}

const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export class AgentIdentityStore {
  private readonly db: Database;
  private readonly anchors: ReadonlySet<string>;
  private readonly verify: (grant: TrustAnchorGrant) => boolean;
  private readonly now: () => number;
  /** Set when the database could not be opened or read: every answer fails closed. */
  private unavailable = false;

  constructor(options: AgentIdentityStoreOptions) {
    this.anchors = new Set(options.trustAnchors);
    this.verify = options.verifyAuthorization;
    this.now = options.now ?? Date.now;
    this.db = new Database(options.dbPath, { create: true });
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA foreign_keys = ON");
      this.createSchema();
    } catch {
      this.unavailable = true;
    }
  }

  private createSchema(): void {
    this.db.run(`CREATE TABLE IF NOT EXISTS agent_identities (
      agent_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      revision INTEGER NOT NULL
    )`);
    this.db.run(`CREATE TABLE IF NOT EXISTS agent_identity_keys (
      key_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      purpose TEXT NOT NULL,
      algorithm TEXT NOT NULL,
      public_key TEXT NOT NULL,
      trust_anchor_id TEXT NOT NULL,
      state TEXT NOT NULL,
      not_before INTEGER NOT NULL,
      not_after INTEGER,
      created_at INTEGER NOT NULL,
      activated_at INTEGER,
      retired_at INTEGER,
      revoked_at INTEGER,
      revocation_reason TEXT,
      compromised_at INTEGER,
      UNIQUE (agent_id, version)
    )`);
    this.db.run(`CREATE TABLE IF NOT EXISTS agent_identity_audit (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      key_id TEXT,
      created_at INTEGER NOT NULL,
      detail_json TEXT NOT NULL
    )`);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_agent_identity_audit ON agent_identity_audit(agent_id, created_at, id)");
    this.db.run(`CREATE TABLE IF NOT EXISTS agent_identity_operations (
      operation_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      created_at INTEGER NOT NULL
    )`);
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }

  /** A consistent copy for backup/restore; WAL state is folded into the file. */
  backup(targetPath: string): void {
    this.db.run("VACUUM INTO ?", [targetPath]);
  }

  identity(agentId: string): AgentIdentityRecord | null {
    if (this.unavailable) return null;
    try {
      const row = this.db.query("SELECT agent_id, created_at, revision FROM agent_identities WHERE agent_id = ?").get(agentId) as
        | { agent_id: string; created_at: number; revision: number }
        | null;
      if (!row) return null;
      return { agentId: row.agent_id, createdAt: row.created_at, revision: row.revision, keys: this.keys(agentId) };
    } catch {
      this.unavailable = true;
      return null;
    }
  }

  private keys(agentId: string): AgentIdentityKey[] {
    return (this.db.query(
      `SELECT key_id, agent_id, version, purpose, algorithm, public_key, trust_anchor_id, state, not_before, not_after,
              created_at, activated_at, retired_at, revoked_at, revocation_reason, compromised_at
       FROM agent_identity_keys WHERE agent_id = ? ORDER BY version ASC`,
    ).all(agentId) as KeyRow[]).map(toKey);
  }

  audit(agentId: string): IdentityAuditEvent[] {
    if (this.unavailable) return [];
    return (this.db.query(
      "SELECT id, agent_id, kind, key_id, created_at, detail_json FROM agent_identity_audit WHERE agent_id = ? ORDER BY created_at ASC, rowid ASC",
    ).all(agentId) as AuditRow[]).map((row) => ({
      id: row.id,
      kind: row.kind,
      agentId: row.agent_id,
      keyId: row.key_id,
      at: row.created_at,
      detail: JSON.parse(row.detail_json) as Record<string, string | number | null>,
    }));
  }

  exportMetadata(agentId: string): ExportedIdentityMetadata | null {
    const identity = this.identity(agentId);
    if (!identity) return null;
    return {
      agentId: identity.agentId,
      createdAt: identity.createdAt,
      revision: identity.revision,
      keys: identity.keys.map((key) => ({
        keyId: key.keyId,
        version: key.version,
        purpose: key.purpose,
        algorithm: key.algorithm,
        publicKey: key.publicKey,
        trustAnchorId: key.trustAnchorId,
        state: key.state,
        notBefore: key.notBefore,
        notAfter: key.notAfter,
      })),
    };
  }

  /** Current authority only. Historical evidence goes through `classifyHistoricalEvidence`. */
  authorize(input: AuthorizeInput): KeyAuthority {
    if (this.unavailable) return { allowed: false, reason: "trust-unavailable" };
    const identity = this.identity(input.agentId);
    if (!identity) {
      return input.trustState === "unavailable"
        ? { allowed: false, reason: "trust-unavailable" }
        : { allowed: false, reason: "unknown-agent" };
    }
    if (input.cachedRevision !== undefined && input.cachedRevision !== identity.revision) {
      return { allowed: false, reason: "stale-view" as KeyAuthorityRefusal };
    }
    return authorizeKey({
      identity,
      agentId: input.agentId,
      keyId: input.keyId,
      purpose: input.purpose,
      at: input.at,
      trustState: input.trustState ?? "available",
    });
  }

  enroll(input: EnrollInput): IdentityResult {
    return this.mutate("enroll", input.operationId, input, () => {
      if (!AGENT_ID_PATTERN.test(input.agentId)) return fail("invalid-identity");
      if (!KEY_ID_PATTERN.test(input.keyId)) return fail("invalid-key-id");
      if (!decodePublicKey(input.publicKey)) return fail("invalid-public-key");
      if (!KEY_PURPOSES.includes(input.purpose)) return fail("invalid-purpose");
      if (!this.anchorAuthorized(input.authorization)) return fail("unauthorized-enrollment");
      if (this.rawIdentityRow(input.agentId)) return fail("identity-exists");

      const at = this.now();
      this.db.run("INSERT INTO agent_identities (agent_id, created_at, revision) VALUES (?, ?, 1)", [input.agentId, at]);
      this.appendAudit({ agentId: input.agentId, kind: "identity_created", keyId: null, at, detail: {} });
      this.insertKey({
        keyId: input.keyId, agentId: input.agentId, version: 1, purpose: input.purpose, algorithm: KEY_ALGORITHMS[0],
        publicKey: input.publicKey, trustAnchorId: this.anchorId(input.authorization), state: "active",
        notBefore: input.notBefore, notAfter: input.notAfter ?? null, createdAt: at, activatedAt: at,
      });
      this.appendAudit({ agentId: input.agentId, kind: "key_enrolled", keyId: input.keyId, at, detail: { purpose: input.purpose, version: 1 } });
      return ok(input.agentId, input.keyId, 1, "active");
    });
  }

  rotate(input: RotateInput): IdentityResult {
    return this.mutate("rotate", input.operationId, input, () => {
      if (!AGENT_ID_PATTERN.test(input.agentId)) return fail("invalid-identity");
      if (!KEY_ID_PATTERN.test(input.keyId)) return fail("invalid-key-id");
      if (!decodePublicKey(input.publicKey)) return fail("invalid-public-key");
      if (!Number.isFinite(input.overlapMs) || input.overlapMs < 0) return fail("invalid-overlap");
      if (!this.anchorAuthorized(input.authorization)) return fail("unauthorized-rotation");
      const identity = this.requireIdentity(input.agentId);
      if (!identity) return fail("unknown-agent");
      if (input.expectedRevision !== undefined && input.expectedRevision !== identity.revision) return fail("stale-revision");
      const existing = this.keyRow(input.keyId);
      if (existing) return fail(existing.agent_id === input.agentId ? "duplicate-key" : "key-belongs-to-another-agent");
      // A rotated-out key that is still unretired means another rotation has not been
      // reconciled yet; a second one would fork the generation chain.
      if (identity.keys.some((key) => key.state === "active" && key.notAfter !== null)) return fail("concurrent-rotation");

      const at = this.now();
      const nextVersion = Math.max(...identity.keys.map((key) => key.version)) + 1;
      const anchorId = this.anchorId(input.authorization);
      for (const key of identity.keys) {
        if (key.state !== "active" || key.notAfter !== null) continue;
        this.db.run("UPDATE agent_identity_keys SET not_after = ? WHERE key_id = ?", [input.notBefore + input.overlapMs, key.keyId]);
        this.appendAudit({
          agentId: input.agentId, kind: "key_rotated", keyId: key.keyId, at,
          detail: { successor: input.keyId, reason: input.reason, notAfter: input.notBefore + input.overlapMs },
        });
      }
      this.insertKey({
        keyId: input.keyId, agentId: input.agentId, version: nextVersion, purpose: this.previousPurpose(identity),
        algorithm: KEY_ALGORITHMS[0], publicKey: input.publicKey, trustAnchorId: anchorId, state: "active",
        notBefore: input.notBefore, notAfter: null, createdAt: at, activatedAt: at,
      });
      this.appendAudit({
        agentId: input.agentId, kind: "key_enrolled", keyId: input.keyId, at,
        detail: { purpose: this.previousPurpose(identity), version: nextVersion, reason: input.reason },
      });
      this.bumpRevision(input.agentId);
      if (input.faultAfterStateWrite) throw new FaultInjected();
      return ok(input.agentId, input.keyId, nextVersion, "active");
    });
  }

  revoke(input: RevokeInput): IdentityResult {
    return this.mutate("revoke", input.operationId, input, () => {
      if (!this.anchorAuthorized(input.authorization)) return fail("unauthorized-revocation");
      const identity = this.requireIdentity(input.agentId);
      if (!identity) return fail("unknown-agent");
      if (input.expectedRevision !== undefined && input.expectedRevision !== identity.revision) return fail("stale-revision");
      const key = identity.keys.find((candidate) => candidate.keyId === input.keyId);
      if (!key) return fail(this.keyRow(input.keyId) ? "key-belongs-to-another-agent" : "unknown-key");
      if (!canTransitionKey(key.state, "revoked")) return fail("already-revoked");
      this.revokeKey(key.keyId, input.reason, this.now());
      this.bumpRevision(input.agentId);
      return ok(input.agentId, key.keyId, key.version, "revoked");
    });
  }

  /**
   * Compromise recovery. The compromised key cannot authorize its own replacement:
   * only an independent trusted anchor may. The revocation, the new key and the
   * audit events commit in one transaction.
   */
  recoverCompromisedKey(input: RecoverInput): IdentityResult {
    return this.mutate("recover", input.operationId, input, () => {
      if (input.authorization.kind === "key-signature") return fail("requires-independent-authorization");
      if (input.authorization.trustState === "unavailable") return fail("trust-unavailable");
      if (!this.anchorAuthorized(input.authorization)) return fail("unauthorized-recovery");
      const identity = this.requireIdentity(input.agentId);
      if (!identity) return fail("unknown-agent");
      const compromised = identity.keys.find((key) => key.keyId === input.compromisedKeyId);
      if (!compromised) return fail(this.keyRow(input.compromisedKeyId) ? "key-belongs-to-another-agent" : "unknown-key");
      if (!decodePublicKey(input.publicKey)) return fail("invalid-public-key");
      if (!KEY_ID_PATTERN.test(input.keyId)) return fail("invalid-key-id");
      const existing = this.keyRow(input.keyId);
      if (existing) return fail(existing.agent_id === input.agentId ? "duplicate-key" : "key-belongs-to-another-agent");

      const at = this.now();
      this.revokeKey(compromised.keyId, "compromise", at);
      const nextVersion = Math.max(...identity.keys.map((key) => key.version)) + 1;
      this.insertKey({
        keyId: input.keyId, agentId: input.agentId, version: nextVersion, purpose: compromised.purpose,
        algorithm: KEY_ALGORITHMS[0], publicKey: input.publicKey, trustAnchorId: this.anchorId(input.authorization), state: "active",
        notBefore: input.notBefore ?? at, notAfter: null, createdAt: at, activatedAt: at,
      });
      this.appendAudit({
        agentId: input.agentId, kind: "key_enrolled", keyId: input.keyId, at,
        detail: { purpose: compromised.purpose, version: nextVersion, reason: "compromise" },
      });
      this.appendAudit({
        agentId: input.agentId, kind: "compromise_recovered", keyId: compromised.keyId, at,
        detail: { successor: input.keyId },
      });
      this.bumpRevision(input.agentId);
      return ok(input.agentId, input.keyId, nextVersion, "active");
    });
  }

  /** Retires every expired active key; callers may run this on a timer or after a rotation. */
  retireDueKeys(agentId: string, at: number = this.now()): string[] {
    if (this.unavailable) return [];
    const identity = this.identity(agentId);
    if (!identity) return [];
    const due = identity.keys.filter((key) => key.state === "active" && key.notAfter !== null && at >= key.notAfter);
    if (due.length === 0) return [];
    this.db.transaction(() => {
      for (const key of due) {
        if (!canTransitionKey(key.state, "retired")) continue;
        this.db.run("UPDATE agent_identity_keys SET state = 'retired', retired_at = ? WHERE key_id = ? AND state = 'active'", [at, key.keyId]);
        this.appendAudit({ agentId, kind: "key_retired", keyId: key.keyId, at, detail: {} });
      }
      this.bumpRevision(agentId);
    })();
    return due.map((key) => key.keyId);
  }

  /** Pending operations left by an interrupted process; inspect, then `recoverOperation`. */
  pendingOperations(): string[] {
    if (this.unavailable) return [];
    return (this.db.query("SELECT operation_id FROM agent_identity_operations WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC")
      .all() as Array<{ operation_id: string }>).map((row) => row.operation_id);
  }

  /** Releases a pending operation so it can be retried; the durable state is unchanged. */
  recoverOperation(operationId: string): "abandoned" | "already-completed" | "unknown" {
    if (this.unavailable) return "unknown";
    const row = this.db.query("SELECT status FROM agent_identity_operations WHERE operation_id = ?").get(operationId) as
      | { status: string }
      | null;
    if (!row) return "unknown";
    if (row.status !== "pending") return "already-completed";
    this.db.run("DELETE FROM agent_identity_operations WHERE operation_id = ? AND status = 'pending'", [operationId]);
    return "abandoned";
  }

  // ── internals ────────────────────────────────────────────────────────────────

  /**
   * Two phases: the intent row commits first (so a crash leaves it visible), then
   * one transaction applies the state change, the audit event and the completion.
   */
  private mutate(kind: string, operationId: string, input: object, apply: () => IdentityResult): IdentityResult {
    if (this.unavailable) return fail("trust-unavailable");
    const contentHash = hash({ kind, ...input });
    const created = this.beginOperation(kind, operationId, (input as { agentId: string }).agentId, contentHash);
    if (created !== "started") return created;

    let result: IdentityResult;
    try {
      result = this.db.transaction(() => {
        const outcome = apply();
        if (!outcome.ok) return outcome;
        this.completeOperation(operationId, outcome);
        return outcome;
      })();
    } catch (error) {
      // The transaction rolled back; the pending row stays so recovery can see it.
      if (error instanceof FaultInjected) return fail("interrupted");
      throw error;
    }
    if (!result.ok) this.db.run("DELETE FROM agent_identity_operations WHERE operation_id = ? AND status = 'pending'", [operationId]);
    return result;
  }

  private beginOperation(kind: string, operationId: string, agentId: string, contentHash: string): "started" | IdentityResult {
    const existing = this.db.query(
      "SELECT status, content_hash, result_json FROM agent_identity_operations WHERE operation_id = ?",
    ).get(operationId) as { status: string; content_hash: string; result_json: string | null } | null;
    if (existing) {
      if (existing.content_hash !== contentHash) return fail("operation-replay-mismatch");
      if (existing.status === "completed" && existing.result_json) return JSON.parse(existing.result_json) as IdentityResult;
      return fail("operation-pending");
    }
    this.db.run(
      "INSERT INTO agent_identity_operations (operation_id, agent_id, kind, content_hash, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
      [operationId, agentId, kind, contentHash, this.now()],
    );
    return "started";
  }

  private completeOperation(operationId: string, result: IdentityResult): void {
    this.db.run(
      "UPDATE agent_identity_operations SET status = 'completed', result_json = ? WHERE operation_id = ? AND status = 'pending'",
      [JSON.stringify(result), operationId],
    );
  }

  private anchorAuthorized(authorization: TrustAnchorGrant | null): boolean {
    if (!authorization) return false;
    if (authorization.trustState === "unavailable") return false;
    if (!this.anchors.has(authorization.anchorId)) return false;
    try {
      return this.verify({ anchorId: authorization.anchorId, proof: authorization.proof }) === true;
    } catch {
      return false;
    }
  }

  private anchorId(authorization: TrustAnchorGrant | { anchorId: string }): string {
    return authorization.anchorId;
  }

  private rawIdentityRow(agentId: string): { agent_id: string } | null {
    return this.db.query("SELECT agent_id FROM agent_identities WHERE agent_id = ?").get(agentId) as { agent_id: string } | null;
  }

  private requireIdentity(agentId: string): AgentIdentityRecord | null {
    return this.identity(agentId);
  }

  private keyRow(keyId: string): { agent_id: string } | null {
    return this.db.query("SELECT agent_id FROM agent_identity_keys WHERE key_id = ?").get(keyId) as { agent_id: string } | null;
  }

  private previousPurpose(identity: AgentIdentityRecord): KeyPurpose {
    return identity.keys[Math.max(0, identity.keys.length - 1)]!.purpose;
  }

  private insertKey(key: {
    keyId: string; agentId: string; version: number; purpose: KeyPurpose; algorithm: string; publicKey: string;
    trustAnchorId: string; state: KeyState; notBefore: number; notAfter: number | null; createdAt: number; activatedAt: number | null;
  }): void {
    this.db.run(
      `INSERT INTO agent_identity_keys
        (key_id, agent_id, version, purpose, algorithm, public_key, trust_anchor_id, state, not_before, not_after,
         created_at, activated_at, retired_at, revoked_at, revocation_reason, compromised_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
      [key.keyId, key.agentId, key.version, key.purpose, key.algorithm, key.publicKey, key.trustAnchorId,
        key.state, key.notBefore, key.notAfter, key.createdAt, key.activatedAt],
    );
  }

  private revokeKey(keyId: string, reason: RevocationReason, at: number): void {
    const row = this.db.query("SELECT agent_id, state FROM agent_identity_keys WHERE key_id = ?").get(keyId) as
      | { agent_id: string; state: KeyState }
      | null;
    if (!row) return;
    this.db.run(
      `UPDATE agent_identity_keys
       SET state = 'revoked', revoked_at = ?, revocation_reason = ?, compromised_at = ?
       WHERE key_id = ?`,
      [at, reason, reason === "compromise" ? at : null, keyId],
    );
    this.appendAudit({ agentId: row.agent_id, kind: "key_revoked", keyId, at, detail: { reason } });
  }

  private bumpRevision(agentId: string): void {
    this.db.run("UPDATE agent_identities SET revision = revision + 1 WHERE agent_id = ?", [agentId]);
  }

  private appendAudit(event: { agentId: string; kind: AuditEventKind; keyId: string | null; at: number; detail: Record<string, string | number | null> }): void {
    this.db.run(
      "INSERT INTO agent_identity_audit (id, agent_id, kind, key_id, created_at, detail_json) VALUES (?, ?, ?, ?, ?, ?)",
      [randomUUID(), event.agentId, event.kind, event.keyId, event.at, JSON.stringify(event.detail)],
    );
  }
}

interface KeyRow {
  key_id: string;
  agent_id: string;
  version: number;
  purpose: KeyPurpose;
  algorithm: string;
  public_key: string;
  trust_anchor_id: string;
  state: KeyState;
  not_before: number;
  not_after: number | null;
  created_at: number;
  activated_at: number | null;
  retired_at: number | null;
  revoked_at: number | null;
  revocation_reason: RevocationReason | null;
  compromised_at: number | null;
}

interface AuditRow {
  id: string;
  agent_id: string;
  kind: AuditEventKind;
  key_id: string | null;
  created_at: number;
  detail_json: string;
}

function toKey(row: KeyRow): AgentIdentityKey {
  return {
    keyId: row.key_id,
    agentId: row.agent_id,
    version: row.version,
    purpose: row.purpose,
    algorithm: row.algorithm as AgentIdentityKey["algorithm"],
    publicKey: row.public_key,
    trustAnchorId: row.trust_anchor_id,
    state: row.state,
    notBefore: row.not_before,
    notAfter: row.not_after,
    createdAt: row.created_at,
    activatedAt: row.activated_at,
    retiredAt: row.retired_at,
    revokedAt: row.revoked_at,
    revocationReason: row.revocation_reason,
    compromisedAt: row.compromised_at,
  };
}

const ok = (agentId: string, keyId: string, version: number, state: KeyState): IdentityResult =>
  ({ ok: true, agentId, keyId, version, state });
const fail = (reason: IdentityFailureReason): IdentityResult => ({ ok: false, reason });
