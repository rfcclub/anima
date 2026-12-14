import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  AGENT_ID_PATTERN,
  KEY_ALGORITHMS,
  KEY_ID_PATTERN,
  KEY_PURPOSES,
  IDENTITY_MUTATION_DOMAIN,
  authorizeKey,
  canTransitionKey,
  canonicalJson,
  recoveryAuthority,
  type AgentIdentityKey,
  type AgentIdentityRecord,
  type GrantFreshness,
  type IdentityMutation,
  type IdentityOperationKind,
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
 * event and completes the operation row, so a reader never sees a half-applied
 * transition. An operation id makes a retried request idempotent: the recorded
 * result is replayed, never re-applied. Each attempt carries a fencing token, so
 * an interrupted holder that wakes up later cannot apply or complete an
 * operation that recovery has since re-issued (see `recoverOperation`).
 *
 * The store only ever holds public keys. Private material stays in the operator's
 * secret storage and is never passed in or returned here.
 */

/** One operator-configured trust anchor vouching for a lifecycle mutation. */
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

/**
 * Verifies a trust anchor's proof **against the mutation being authorized**. The
 * verifier receives the canonical, domain-separated mutation (operation kind,
 * operation id, agent, target key, replacement public key, policy fields and
 * freshness window), so a proof issued for a different action, agent or key
 * cannot authorize this one. Returning `false` or throwing refuses the mutation.
 */
export type MutationVerifier = (grant: TrustAnchorGrant, mutation: IdentityMutation) => boolean;

export interface AgentIdentityStoreOptions {
  dbPath: string;
  /** Fixed at construction: the public surface offers no way to add or replace an anchor. */
  trustAnchors: readonly string[];
  /**
   * The subset of `trustAnchors` that counts as *independent* recovery authority.
   * Kid keys outside this set can enroll, rotate and revoke but can never recover
   * from a compromise. Empty by default: recovery is impossible unless the
   * operator deliberately configures a recovery root.
   */
  recoveryAnchors?: readonly string[];
  verifyAuthorization: MutationVerifier;
  /** How old a grant may be and still authorize a mutation. Defaults to five minutes. */
  grantMaxAgeMs?: number;
  now?: () => number;
  /**
   * Test-only seam. `interleave` runs inside a mutation's write transaction after
   * its pre-checks and before its state writes, letting a test write the rows a
   * competing process would already have committed. It is fixed at construction,
   * so no operation payload can reach it; production code never sets it.
   */
  testHooks?: { interleave?: (db: Database) => void };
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
  | "not-a-recovery-anchor"
  | "same-anchor-as-compromised-key"
  | "already-revoked"
  | "stale-revision"
  | "concurrent-rotation"
  | "operation-replay-mismatch"
  | "operation-pending"
  | "fenced"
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
  /** Test-only seam: fails after the state writes so a rollback and recovery can be exercised. */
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
    supersededBy: string | null;
  }>;
};

class FaultInjected extends Error {}
/** Thrown inside a transaction when the attempt no longer owns its operation row. */
class Fenced extends Error {}
/**
 * Thrown to refuse a mutation *after* it has begun writing, so the half-applied
 * transaction rolls back instead of committing a refusal's partial writes.
 */
class Rejected extends Error {
  constructor(readonly reason: IdentityFailureReason) {
    super(reason);
  }
}

function reject(reason: IdentityFailureReason): never {
  throw new Rejected(reason);
}

const PUBLIC_KEY_BYTES = 32;
const DEFAULT_GRANT_MAX_AGE_MS = 5 * 60_000;

function encodePublicKey(raw: Buffer): string {
  return raw.toString("base64url");
}

function decodePublicKey(value: string): Buffer | null {
  if (typeof value !== "string" || value.length !== 43 || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const raw = Buffer.from(value, "base64url");
  if (raw.length !== PUBLIC_KEY_BYTES) return null;
  return encodePublicKey(raw) === value ? raw : null;
}

/** Canonical hash: identical inputs always hash the same regardless of key order. */
const hash = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");

export class AgentIdentityStore {
  private readonly db: Database;
  private readonly anchors: ReadonlySet<string>;
  private readonly recoveryAnchors: ReadonlySet<string>;
  private readonly verify: MutationVerifier;
  private readonly now: () => number;
  private readonly grantMaxAgeMs: number;
  private readonly testHooks?: { interleave?: (db: Database) => void };
  /** Set when the database could not be opened or read: every answer fails closed. */
  private unavailable = false;

  constructor(options: AgentIdentityStoreOptions) {
    this.anchors = new Set(options.trustAnchors);
    this.recoveryAnchors = new Set(options.recoveryAnchors ?? []);
    this.verify = options.verifyAuthorization;
    this.now = options.now ?? Date.now;
    this.grantMaxAgeMs = options.grantMaxAgeMs ?? DEFAULT_GRANT_MAX_AGE_MS;
    this.testHooks = options.testHooks;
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
      superseded_by TEXT,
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
      attempt_token TEXT,
      result_json TEXT,
      created_at INTEGER NOT NULL
    )`);
    this.migrateSchema();
  }

  /** Additive migrations so a database written by an earlier build keeps working. */
  private migrateSchema(): void {
    const columns = (table: string): Set<string> =>
      new Set((this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns("agent_identity_keys").has("superseded_by")) {
      this.db.run("ALTER TABLE agent_identity_keys ADD COLUMN superseded_by TEXT");
    }
    const operations = columns("agent_identity_operations");
    if (!operations.has("attempt_token")) {
      this.db.run("ALTER TABLE agent_identity_operations ADD COLUMN attempt_token TEXT");
    }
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
              superseded_by, created_at, activated_at, retired_at, revoked_at, revocation_reason, compromised_at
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
        supersededBy: key.supersededBy,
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
    const at = this.now();
    return this.mutate("enroll", input.operationId, input, at, (fence) => {
      if (!AGENT_ID_PATTERN.test(input.agentId)) return fail("invalid-identity");
      if (!KEY_ID_PATTERN.test(input.keyId)) return fail("invalid-key-id");
      if (!decodePublicKey(input.publicKey)) return fail("invalid-public-key");
      if (!KEY_PURPOSES.includes(input.purpose)) return fail("invalid-purpose");
      // Authorization is checked before any store state is inspected, so an
      // unauthorized caller learns nothing about existing identities or key ids.
      if (!this.authorizeMutation(input.authorization, this.enrollMutation(input, at), at)) {
        return fail("unauthorized-enrollment");
      }
      const existingKey = this.keyRow(input.keyId);
      if (existingKey) return fail(existingKey.agent_id === input.agentId ? "duplicate-key" : "key-belongs-to-another-agent");
      if (this.rawIdentityRow(input.agentId)) return fail("identity-exists");
      fence.assertOwned();
      this.interleave();

      // Both writes are guarded and refuse instead of throwing: two enrollments
      // racing on the same agent or key can never raise a raw SQLite constraint
      // error, and a refusal rolls back everything written by this attempt.
      const created = this.db.run(
        "INSERT INTO agent_identities (agent_id, created_at, revision) VALUES (?, ?, 1) ON CONFLICT (agent_id) DO NOTHING",
        [input.agentId, at],
      );
      if (changes(created) === 0) reject("identity-exists");
      this.appendAudit({ agentId: input.agentId, kind: "identity_created", keyId: null, at, detail: {} });
      if (!this.insertKey({
        keyId: input.keyId, agentId: input.agentId, version: 1, purpose: input.purpose, algorithm: KEY_ALGORITHMS[0],
        publicKey: input.publicKey, trustAnchorId: this.anchorId(input.authorization!), state: "active",
        notBefore: input.notBefore, notAfter: input.notAfter ?? null, supersededBy: null, createdAt: at, activatedAt: at,
      })) {
        const taken = this.keyRow(input.keyId);
        reject(taken && taken.agent_id !== input.agentId ? "key-belongs-to-another-agent" : "duplicate-key");
      }
      this.appendAudit({ agentId: input.agentId, kind: "key_enrolled", keyId: input.keyId, at, detail: { purpose: input.purpose, version: 1 } });
      return ok(input.agentId, input.keyId, 1, "active");
    });
  }

  rotate(input: RotateInput): IdentityResult {
    const at = this.now();
    return this.mutate("rotate", input.operationId, input, at, (fence) => {
      if (!AGENT_ID_PATTERN.test(input.agentId)) return fail("invalid-identity");
      if (!KEY_ID_PATTERN.test(input.keyId)) return fail("invalid-key-id");
      if (!decodePublicKey(input.publicKey)) return fail("invalid-public-key");
      if (!Number.isFinite(input.overlapMs) || input.overlapMs < 0) return fail("invalid-overlap");
      if (!this.authorizeMutation(input.authorization, this.rotateMutation(input, at), at)) {
        return fail("unauthorized-rotation");
      }
      const identity = this.requireIdentity(input.agentId);
      if (!identity) return fail("unknown-agent");
      if (input.expectedRevision !== undefined && input.expectedRevision !== identity.revision) return fail("stale-revision");
      const existing = this.keyRow(input.keyId);
      if (existing) return fail(existing.agent_id === input.agentId ? "duplicate-key" : "key-belongs-to-another-agent");
      // A key that was already rotated out and not yet retired means another
      // rotation has not been reconciled; a second one would fork the chain. This
      // is keyed on the recorded successor, never on `notAfter`, so a normally
      // enrolled key with a finite validity window can still rotate ahead of expiry.
      if (identity.keys.some((key) => key.state === "active" && key.supersededBy !== null)) return fail("concurrent-rotation");
      fence.assertOwned();
      this.interleave();

      const nextVersion = Math.max(...identity.keys.map((key) => key.version)) + 1;
      const anchorId = this.anchorId(input.authorization!);
      const purpose = this.previousPurpose(identity);
      const overlapEnd = input.notBefore + input.overlapMs;
      // Every predecessor claim is conditional. If none applies, a concurrent
      // rotation already linked this identity's keys to its own successor and this
      // attempt must refuse rather than insert a second active successor.
      let superseded = 0;
      for (const key of identity.keys) {
        if (key.state !== "active" || key.supersededBy !== null) continue;
        // Cap the overlap at the predecessor's own expiry: rotation never extends
        // the authority of the key it replaces.
        const notAfter = key.notAfter === null ? overlapEnd : Math.min(key.notAfter, overlapEnd);
        const applied = this.db.run(
          "UPDATE agent_identity_keys SET not_after = ?, superseded_by = ? WHERE key_id = ? AND state = 'active' AND superseded_by IS NULL",
          [notAfter, input.keyId, key.keyId],
        );
        if (changes(applied) === 0) continue;
        superseded += 1;
        this.appendAudit({
          agentId: input.agentId, kind: "key_rotated", keyId: key.keyId, at,
          detail: { successor: input.keyId, reason: input.reason, notAfter },
        });
      }
      if (superseded === 0) reject("concurrent-rotation");
      if (!this.insertKey({
        keyId: input.keyId, agentId: input.agentId, version: nextVersion, purpose,
        algorithm: KEY_ALGORITHMS[0], publicKey: input.publicKey, trustAnchorId: anchorId, state: "active",
        notBefore: input.notBefore, notAfter: null, supersededBy: null, createdAt: at, activatedAt: at,
      })) {
        const taken = this.keyRow(input.keyId);
        reject(taken ? (taken.agent_id === input.agentId ? "duplicate-key" : "key-belongs-to-another-agent") : "concurrent-rotation");
      }
      this.appendAudit({
        agentId: input.agentId, kind: "key_enrolled", keyId: input.keyId, at,
        detail: { purpose, version: nextVersion, reason: input.reason },
      });
      this.bumpRevision(input.agentId);
      if (input.faultAfterStateWrite) throw new FaultInjected();
      return ok(input.agentId, input.keyId, nextVersion, "active");
    });
  }

  revoke(input: RevokeInput): IdentityResult {
    const at = this.now();
    return this.mutate("revoke", input.operationId, input, at, (fence) => {
      if (!this.authorizeMutation(input.authorization, this.revokeMutation(input, at), at)) {
        return fail("unauthorized-revocation");
      }
      const identity = this.requireIdentity(input.agentId);
      if (!identity) return fail("unknown-agent");
      if (input.expectedRevision !== undefined && input.expectedRevision !== identity.revision) return fail("stale-revision");
      const key = identity.keys.find((candidate) => candidate.keyId === input.keyId);
      if (!key) return fail(this.keyRow(input.keyId) ? "key-belongs-to-another-agent" : "unknown-key");
      if (!canTransitionKey(key.state, "revoked")) return fail("already-revoked");
      fence.assertOwned();
      this.interleave();
      if (!this.revokeKey(key.keyId, input.reason, at)) reject("already-revoked");
      this.bumpRevision(input.agentId);
      return ok(input.agentId, key.keyId, key.version, "revoked");
    });
  }

  /**
   * Compromise recovery. The compromised key cannot authorize its own replacement:
   * only an **independent** trusted anchor may, meaning an anchor configured as a
   * recovery root that is also not the anchor that enrolled or last rotated the
   * compromised key. The revocation, the new key and the audit events commit in
   * one transaction, fenced on this attempt's ownership of the operation row.
   */
  recoverCompromisedKey(input: RecoverInput): IdentityResult {
    const at = this.now();
    return this.mutate("recover", input.operationId, input, at, (fence) => {
      if (input.authorization.kind === "key-signature") return fail("requires-independent-authorization");
      if (input.authorization.trustState === "unavailable") return fail("trust-unavailable");
      const identity = this.requireIdentity(input.agentId);
      if (!identity) return fail("unknown-agent");
      const compromised = identity.keys.find((key) => key.keyId === input.compromisedKeyId);
      if (!compromised) return fail(this.keyRow(input.compromisedKeyId) ? "key-belongs-to-another-agent" : "unknown-key");
      // A revoked key is already out of service; revoking it again would only
      // append a misleading audit event.
      if (!canTransitionKey(compromised.state, "revoked")) return fail("already-revoked");
      if (!decodePublicKey(input.publicKey)) return fail("invalid-public-key");
      if (!KEY_ID_PATTERN.test(input.keyId)) return fail("invalid-key-id");
      const existing = this.keyRow(input.keyId);
      if (existing) return fail(existing.agent_id === input.agentId ? "duplicate-key" : "key-belongs-to-another-agent");

      const authority = recoveryAuthority({
        authorizationAnchorId: input.authorization.anchorId,
        recoveryAnchors: [...this.recoveryAnchors],
        trustAnchors: [...this.anchors],
        compromisedKey: compromised,
        trustState: "available",
      });
      if (!authority.allowed) {
        if (authority.reason === "trust-unavailable") return fail("trust-unavailable");
        if (authority.reason === "anchor-not-registered") return fail("unauthorized-recovery");
        if (authority.reason === "not-a-recovery-anchor") return fail("not-a-recovery-anchor");
        return fail("same-anchor-as-compromised-key");
      }
      if (!this.authorizeMutation(input.authorization, this.recoverMutation(input, at), at)) {
        return fail("unauthorized-recovery");
      }
      fence.assertOwned();
      this.interleave();

      // The revocation is the guard for the replacement: if the compromised key is
      // no longer revocable, another process has already revoked it, so inserting
      // a recovery key now would fork the lineage and duplicate the audit trail.
      if (!this.revokeKey(compromised.keyId, "compromise", at)) reject("already-revoked");
      const nextVersion = Math.max(...identity.keys.map((key) => key.version)) + 1;
      if (!this.insertKey({
        keyId: input.keyId, agentId: input.agentId, version: nextVersion, purpose: compromised.purpose,
        algorithm: KEY_ALGORITHMS[0], publicKey: input.publicKey, trustAnchorId: this.anchorId(input.authorization), state: "active",
        notBefore: input.notBefore ?? at, notAfter: null, supersededBy: null, createdAt: at, activatedAt: at,
      })) {
        const taken = this.keyRow(input.keyId);
        reject(taken ? (taken.agent_id === input.agentId ? "duplicate-key" : "key-belongs-to-another-agent") : "already-revoked");
      }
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
    const retired: string[] = [];
    this.db.transaction(() => {
      for (const key of due) {
        if (!canTransitionKey(key.state, "retired")) continue;
        const applied = this.db.run(
          "UPDATE agent_identity_keys SET state = 'retired', retired_at = ? WHERE key_id = ? AND state = 'active'",
          [at, key.keyId],
        );
        // A concurrent state change means this key is no longer ours to retire: do
        // not append an audit event for a transition that did not happen.
        if (changes(applied) === 0) continue;
        this.appendAudit({ agentId, kind: "key_retired", keyId: key.keyId, at, detail: {} });
        retired.push(key.keyId);
      }
      if (retired.length > 0) this.bumpRevision(agentId);
    }).immediate();
    return retired;
  }

  /** Pending operations left by an interrupted process; inspect, then `recoverOperation`. */
  pendingOperations(): string[] {
    if (this.unavailable) return [];
    return (this.db.query("SELECT operation_id FROM agent_identity_operations WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC")
      .all() as Array<{ operation_id: string }>).map((row) => row.operation_id);
  }

  /**
   * Abandons a pending operation so it can be retried. The operation's content
   * digest is preserved (a retry with different content is still refused) and the
   * attempt token is cleared, so the interrupted holder can no longer apply or
   * complete the operation: its next fenced write fails inside the transaction.
   */
  recoverOperation(operationId: string): "abandoned" | "already-completed" | "unknown" {
    if (this.unavailable) return "unknown";
    return this.db.transaction((): "abandoned" | "already-completed" | "unknown" => {
      const row = this.db.query("SELECT status FROM agent_identity_operations WHERE operation_id = ?").get(operationId) as
        | { status: string }
        | null;
      if (!row) return "unknown";
      if (row.status !== "pending") return "already-completed";
      // Clearing the token is what fences the previous holder out: any later
      // fenced write by that attempt no longer matches and rolls back.
      const applied = this.db.run(
        "UPDATE agent_identity_operations SET status = 'abandoned', attempt_token = NULL WHERE operation_id = ? AND status = 'pending'",
        [operationId],
      );
      return changes(applied) === 0 ? "unknown" : "abandoned";
    }).immediate();
  }

  // ── internals ────────────────────────────────────────────────────────────────

  /**
   * Two phases: the intent row (content digest + canonical mutation + attempt
   * token) commits first, so a crash leaves it visible, then one transaction
   * re-asserts ownership and applies the state change, the audit event and the
   * completion together.
   */
  private mutate(
    kind: IdentityOperationKind,
    operationId: string,
    input: object,
    at: number,
    apply: (fence: OperationFence) => IdentityResult,
  ): IdentityResult {
    if (this.unavailable) return fail("trust-unavailable");
    // The test-only crash seam is not part of the operation's content: a retry of
    // the same operation after an interruption must still be recognised as one.
    const { faultAfterStateWrite: _fault, ...content } = input as { faultAfterStateWrite?: boolean };
    const contentHash = hash({ kind, ...content });
    const attemptToken = randomUUID();
    // Recording the intent and taking ownership of it happen in one immediate
    // transaction, so another store instance can never observe the row between
    // the insert and the token claim.
    const begun = this.db.transaction(() => {
      const decision = this.beginOperation(kind, operationId, (input as { agentId: string }).agentId, contentHash, at);
      if (decision !== "started") return decision;
      this.db.run(
        "UPDATE agent_identity_operations SET status = 'pending', attempt_token = ? WHERE operation_id = ?",
        [attemptToken, operationId],
      );
      return "started";
    }).immediate();
    if (begun !== "started") return begun;

    let result: IdentityResult;
    try {
      // `.immediate()` takes the write lock before the ownership check, so the
      // fence and the state writes it guards cannot interleave with another
      // connection's recovery or takeover.
      result = this.db.transaction(() => {
        const outcome = apply({
          assertOwned: () => {
            const owner = this.db.query(
              "SELECT status, attempt_token FROM agent_identity_operations WHERE operation_id = ?",
            ).get(operationId) as { status: string; attempt_token: string | null } | null;
            if (!owner || owner.status !== "pending" || owner.attempt_token !== attemptToken) throw new Fenced();
          },
        });
        if (!outcome.ok) return outcome;
        this.completeOperation(operationId, attemptToken, outcome);
        return outcome;
      }).immediate();
    } catch (error) {
      // The transaction rolled back; the pending row stays so recovery can see it.
      if (error instanceof FaultInjected) return fail("interrupted");
      if (error instanceof Fenced) return fail("fenced");
      // A refusal raised from inside the transaction is an ordinary refusal: fall
      // through to the same cleanup an `ok: false` return takes, so the abandoned
      // operation row does not make a legitimate retry look like a live attempt.
      if (!(error instanceof Rejected)) throw error;
      result = fail(error.reason);
    }
    if (!result.ok) {
      this.db.run(
        "DELETE FROM agent_identity_operations WHERE operation_id = ? AND status = 'pending' AND attempt_token = ?",
        [operationId, attemptToken],
      );
    }
    return result;
  }

  private beginOperation(
    kind: IdentityOperationKind,
    operationId: string,
    agentId: string,
    contentHash: string,
    at: number,
  ): "started" | IdentityResult {
    const existing = this.db.query(
      "SELECT status, content_hash, result_json FROM agent_identity_operations WHERE operation_id = ?",
    ).get(operationId) as { status: string; content_hash: string; result_json: string | null } | null;
    if (existing) {
      if (existing.content_hash !== contentHash) return fail("operation-replay-mismatch");
      if (existing.status === "completed" && existing.result_json) return JSON.parse(existing.result_json) as IdentityResult;
      // `pending` here can only be a live holder or a crash residue, and only
      // `recoverOperation` may turn the latter into `abandoned`.
      if (existing.status !== "abandoned") return fail("operation-pending");
    }
    if (existing) {
      this.db.run(
        "UPDATE agent_identity_operations SET kind = ?, created_at = ? WHERE operation_id = ?",
        [kind, at, operationId],
      );
      return "started";
    }
    this.db.run(
      "INSERT INTO agent_identity_operations (operation_id, agent_id, kind, content_hash, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
      [operationId, agentId, kind, contentHash, at],
    );
    return "started";
  }

  /**
   * Completion is fenced: it only writes while this attempt still owns a pending
   * row. Zero affected rows means another attempt took the operation over, so the
   * whole transaction (state writes included) is rolled back.
   */
  private completeOperation(operationId: string, attemptToken: string, result: IdentityResult): void {
    const applied = this.db.run(
      "UPDATE agent_identity_operations SET status = 'completed', result_json = ?, attempt_token = NULL WHERE operation_id = ? AND status = 'pending' AND attempt_token = ?",
      [JSON.stringify(result), operationId, attemptToken],
    );
    if (changes(applied) === 0) throw new Fenced();
  }

  /** Builds and verifies the canonical mutation a grant has to authorize. */
  private authorizeMutation(
    authorization: TrustAnchorGrant | null,
    mutation: IdentityMutation,
    at: number,
  ): boolean {
    if (!authorization) return false;
    if (authorization.trustState === "unavailable") return false;
    if (!this.anchors.has(authorization.anchorId)) return false;
    // The freshness window is part of the mutation the proof must bind, so a grant
    // issued for an earlier window cannot authorize this application of it.
    if (mutation.freshness.at !== at || mutation.freshness.maxAgeMs !== this.grantMaxAgeMs) return false;
    try {
      return this.verify({ anchorId: authorization.anchorId, proof: authorization.proof }, mutation) === true;
    } catch {
      return false;
    }
  }

  private freshness(at: number): GrantFreshness {
    return { maxAgeMs: this.grantMaxAgeMs, at };
  }

  private enrollMutation(input: EnrollInput, at: number): IdentityMutation {
    return {
      domain: IDENTITY_MUTATION_DOMAIN,
      operation: "enroll",
      operationId: input.operationId,
      agentId: input.agentId,
      keyId: input.keyId,
      publicKey: input.publicKey,
      purpose: input.purpose,
      notBefore: input.notBefore,
      notAfter: input.notAfter ?? null,
      overlapMs: null,
      reason: null,
      expectedRevision: null,
      compromisedKeyId: null,
      freshness: this.freshness(at),
    };
  }

  private rotateMutation(input: RotateInput, at: number): IdentityMutation {
    return {
      domain: IDENTITY_MUTATION_DOMAIN,
      operation: "rotate",
      operationId: input.operationId,
      agentId: input.agentId,
      keyId: input.keyId,
      publicKey: input.publicKey,
      purpose: null,
      notBefore: input.notBefore,
      notAfter: null,
      overlapMs: input.overlapMs,
      reason: input.reason,
      expectedRevision: input.expectedRevision ?? null,
      compromisedKeyId: null,
      freshness: this.freshness(at),
    };
  }

  private revokeMutation(input: RevokeInput, at: number): IdentityMutation {
    return {
      domain: IDENTITY_MUTATION_DOMAIN,
      operation: "revoke",
      operationId: input.operationId,
      agentId: input.agentId,
      keyId: input.keyId,
      publicKey: null,
      purpose: null,
      notBefore: null,
      notAfter: null,
      overlapMs: null,
      reason: input.reason,
      expectedRevision: input.expectedRevision ?? null,
      compromisedKeyId: null,
      freshness: this.freshness(at),
    };
  }

  private recoverMutation(input: RecoverInput, at: number): IdentityMutation {
    const replacement = input.keyId;
    return {
      domain: IDENTITY_MUTATION_DOMAIN,
      operation: "recover",
      operationId: input.operationId,
      agentId: input.agentId,
      keyId: replacement,
      publicKey: input.publicKey,
      purpose: null,
      notBefore: input.notBefore ?? null,
      notAfter: null,
      overlapMs: null,
      reason: input.reason,
      expectedRevision: null,
      compromisedKeyId: input.compromisedKeyId,
      freshness: this.freshness(at),
    };
  }

  private anchorId(authorization: { anchorId: string }): string {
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

  /** Test-only: let a competing writer commit rows between this attempt's checks and its guarded writes. */
  private interleave(): void {
    this.testHooks?.interleave?.(this.db);
  }

  private previousPurpose(identity: AgentIdentityRecord): KeyPurpose {
    return identity.keys[Math.max(0, identity.keys.length - 1)]!.purpose;
  }

  private insertKey(key: {
    keyId: string; agentId: string; version: number; purpose: KeyPurpose; algorithm: string; publicKey: string;
    trustAnchorId: string; state: KeyState; notBefore: number; notAfter: number | null; supersededBy: string | null;
    createdAt: number; activatedAt: number | null;
  }): boolean {
    const applied = this.db.run(
      `INSERT INTO agent_identity_keys
        (key_id, agent_id, version, purpose, algorithm, public_key, trust_anchor_id, state, not_before, not_after,
         superseded_by, created_at, activated_at, retired_at, revoked_at, revocation_reason, compromised_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)
       ON CONFLICT DO NOTHING`,
      [key.keyId, key.agentId, key.version, key.purpose, key.algorithm, key.publicKey, key.trustAnchorId,
        key.state, key.notBefore, key.notAfter, key.supersededBy, key.createdAt, key.activatedAt],
    );
    return changes(applied) > 0;
  }

  /**
   * Applies a revocation only while the key can still transition to `revoked`, and
   * only once: a key already revoked appends no second audit event.
   */
  private revokeKey(keyId: string, reason: RevocationReason, at: number): boolean {
    const row = this.db.query("SELECT agent_id, state FROM agent_identity_keys WHERE key_id = ?").get(keyId) as
      | { agent_id: string; state: KeyState }
      | null;
    if (!row) return false;
    if (!canTransitionKey(row.state, "revoked")) return false;
    const applied = this.db.run(
      `UPDATE agent_identity_keys
       SET state = 'revoked', revoked_at = ?, revocation_reason = ?, compromised_at = ?
       WHERE key_id = ? AND state = ?`,
      [at, reason, reason === "compromise" ? at : null, keyId, row.state],
    );
    if (changes(applied) === 0) return false;
    this.appendAudit({ agentId: row.agent_id, kind: "key_revoked", keyId, at, detail: { reason } });
    return true;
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

/** The ownership check a caller's transaction closure can run before writing. */
export interface OperationFence {
  /** Throws (rolling the transaction back) when this attempt no longer owns the operation row. */
  assertOwned(): void;
}

/** `bun:sqlite` reports affected rows on the statement, not as a return value. */
function changes(statement: { changes?: number } | unknown): number {
  const value = (statement as { changes?: number }).changes;
  return typeof value === "number" ? value : 0;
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
  superseded_by: string | null;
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
    supersededBy: row.superseded_by,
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
