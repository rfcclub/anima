/**
 * Durable candidate ledger for the proactive background trial (#1342).
 *
 * One row per occurrence: a semantic occurrence key names the event once and for all (never a lease id, so a
 * renewed lease or a reclaimed claim lands on the same row). The row carries the immutable scope (agent, channel,
 * trigger), the owner-activity generation, the candidate revision and source version, distinct preparation and
 * delivery claim generations, what was prepared, why now, the originating message or job, the decision still
 * needed (if any) and the outcome.
 *
 * The state machine lives in `proactive-candidate-rules.ts`, proven with gdp-wired; every write here asks those
 * functions first inside one SQLite transaction. No trigger, no model and no sending live in this slice: a
 * `would-deliver` record is the terminal shadow outcome and can never become an actual delivery.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  admitClaim,
  admitFencedWrite,
  admitSettlement,
  nextCandidateState,
  recoveryDecision,
  recoveryRewritesCandidate,
  type CandidateEvent,
} from "./proactive-candidate-rules";

export type CandidateStateName =
  | "pending"
  | "held"
  | "suppressed"
  | "silent"
  | "refused"
  | "failed"
  | "budget_blocked"
  | "would_deliver"
  | "delivered"
  | "unknown";

export type ClaimType = "preparation" | "delivery";

const STATE_CODE: Record<CandidateStateName, number> = {
  pending: 0,
  held: 1,
  suppressed: 2,
  silent: 3,
  refused: 4,
  failed: 5,
  budget_blocked: 6,
  would_deliver: 7,
  delivered: 8,
  unknown: 9,
};

const STATE_NAME: Record<number, CandidateStateName> = Object.fromEntries(
  Object.entries(STATE_CODE).map(([name, code]) => [code, name as CandidateStateName]),
);

const CLAIM_CODE: Record<ClaimType, number> = { preparation: 0, delivery: 1 };

/** Maximum length of any stored free-text field, so the ledger never keeps raw context. */
export const MAX_TEXT = 400;
/** Default retention for terminal occurrences: seven days. */
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Default cap on retained terminal occurrences. */
export const DEFAULT_MAX_TERMINAL_ROWS = 5000;

export interface OccurrenceScope {
  agentId: string;
  channel: string;
  triggerKind: string;
}

export interface OriginRef {
  kind: "message" | "job";
  ref: string;
}

export interface CandidateInput extends OccurrenceScope {
  occurrenceKey?: string;
  ownerGeneration: number;
  candidateRevision: number;
  sourceVersion: number;
  preparedSummary: string;
  whyNow: string;
  origin: OriginRef;
  decisionNeeded?: string | null;
  now: number;
}

export interface ProactiveCandidate {
  id: string;
  occurrenceKey: string;
  agentId: string;
  channel: string;
  triggerKind: string;
  ownerGeneration: number;
  candidateRevision: number;
  sourceVersion: number;
  state: CandidateStateName;
  preparationGeneration: number;
  deliveryGeneration: number;
  preparedSummary: string;
  whyNow: string;
  origin: OriginRef;
  decisionNeeded: string | null;
  outcome: CandidateStateName | null;
  createdAt: number;
  updatedAt: number;
  terminalAt: number | null;
}

export interface ProactiveClaim {
  occurrenceKey: string;
  claimType: ClaimType;
  generation: number;
  status: "active" | "completed" | "released" | "unknown";
  dispatched: boolean;
  leaseExpiresAt: number;
  claimedAt: number;
  closedAt: number | null;
}

export type CreateOrGetResult =
  | { ok: true; candidate: ProactiveCandidate; created: boolean }
  | { ok: false; reason: "scope-conflict" };

export type ClaimResult =
  | { ok: true; claim: ProactiveClaim }
  | { ok: false; reason: "not-found" | "terminal" | "held" | "already-claimed" };

export type WriteResult =
  | { ok: true; candidate: ProactiveCandidate }
  | { ok: false; reason: "not-found" | "stale-claim" | "terminal" | "illegal-transition" };

export type PreparationOutcome =
  | "suppressed"
  | "silent"
  | "refused"
  | "failed"
  | "budget_blocked"
  | "would_deliver";

export type DeliveryOutcome = "delivered" | "unknown";

export interface RecoveryRecord {
  occurrenceKey: string;
  claimType: ClaimType;
  generation: number;
  action: "released" | "unknown";
}

export interface LedgerOptions {
  retentionMs?: number;
  maxTerminalRows?: number;
}

/**
 * The stable semantic occurrence key. Built from the scope, the origin and a semantic slot the caller names
 * (for example a calendar day, or a turn id), never from a lease or claim id, so a reclaim or a renewed lease
 * lands on the same occurrence.
 */
export function occurrenceKeyFor(input: OccurrenceScope & { origin: OriginRef; slot: string }): string {
  const material = JSON.stringify([input.agentId, input.channel, input.triggerKind, input.origin.kind, input.origin.ref, input.slot]);
  return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

/** Bounded, credential-free text: trimmed to MAX_TEXT and refused if it carries a credential-shaped token. */
export function boundText(value: string, field: string): string {
  const text = value.trim();
  if (SECRET_SHAPE.test(text)) throw new Error(`refusing credential-shaped value in ${field}`);
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

const SECRET_SHAPE = /(sk-[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{4,})/i;

export class ProactiveLedger {
  private readonly db: Database;
  private readonly retentionMs: number;
  private readonly maxTerminalRows: number;

  constructor(dbPath: string, options: LedgerOptions = {}) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA busy_timeout=3000");
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxTerminalRows = options.maxTerminalRows ?? DEFAULT_MAX_TERMINAL_ROWS;
    this.ensureSchema();
  }

  close(): void {
    this.db.close();
  }

  schemaObjects(): string[] {
    return (this.db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name").all() as Array<{ name: string }>)
      .map((row) => row.name);
  }

  /** Creates the occurrence or returns the existing one. The same key with a different scope is refused. */
  createOrGet(input: CandidateInput): CreateOrGetResult {
    const occurrenceKey = input.occurrenceKey ?? occurrenceKeyFor({ ...input, slot: `${input.origin.kind}:${input.origin.ref}` });
    const preparedSummary = boundText(input.preparedSummary, "preparedSummary");
    const whyNow = boundText(input.whyNow, "whyNow");
    const decisionNeeded = input.decisionNeeded == null ? null : boundText(input.decisionNeeded, "decisionNeeded");
    return this.transaction(() => {
      const existing = this.rowByKey(occurrenceKey);
      if (existing) {
        if (existing.agent_id !== input.agentId || existing.channel !== input.channel || existing.trigger_kind !== input.triggerKind) {
          return { ok: false, reason: "scope-conflict" } as const;
        }
        return { ok: true, candidate: mapCandidate(existing), created: false } as const;
      }
      const id = crypto.randomUUID();
      this.db.run(`
        INSERT INTO proactive_candidates (
          id, occurrence_key, agent_id, channel, trigger_kind, owner_generation, candidate_revision, source_version,
          state, prepared_summary, why_now, origin_kind, origin_ref, decision_needed, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
      `, [id, occurrenceKey, input.agentId, input.channel, input.triggerKind, input.ownerGeneration, input.candidateRevision,
        input.sourceVersion, preparedSummary, whyNow, input.origin.kind, input.origin.ref, decisionNeeded, input.now, input.now]);
      return { ok: true, candidate: this.requireCandidate(occurrenceKey), created: true } as const;
    });
  }

  get(occurrenceKey: string): ProactiveCandidate | null {
    const row = this.rowByKey(occurrenceKey);
    return row ? mapCandidate(row) : null;
  }

  activeClaim(occurrenceKey: string, claimType: ClaimType): ProactiveClaim | null {
    const row = this.db.query(`SELECT * FROM proactive_claims WHERE occurrence_id = ? AND claim_type = ? AND status = 'active'`)
      .get(occurrenceKey, CLAIM_CODE[claimType]) as Record<string, unknown> | null;
    return row ? mapClaim(row) : null;
  }

  claimHistory(occurrenceKey: string, claimType: ClaimType): ProactiveClaim[] {
    const rows = this.db.query("SELECT * FROM proactive_claims WHERE occurrence_id = ? AND claim_type = ? ORDER BY generation")
      .all(occurrenceKey, CLAIM_CODE[claimType]) as Array<Record<string, unknown>>;
    return rows.map(mapClaim);
  }

  /**
   * Claims an occurrence for one claim type. At most one active claim of a type exists at a time (partial unique
   * index plus the `admitClaim` rule). A terminal occurrence admits no claim.
   */
  claim(occurrenceKey: string, claimType: ClaimType, input: { now: number; leaseMs: number }): ClaimResult {
    return this.transaction(() => {
      const row = this.rowByKey(occurrenceKey);
      if (!row) return { ok: false, reason: "not-found" } as const;
      const state = row.state as number;
      const active = this.activeClaim(occurrenceKey, claimType);
      if (admitClaim(state, active ? 1 : 0, CLAIM_CODE[claimType]) !== 1) {
        if (state >= 2) return { ok: false, reason: "terminal" } as const;
        if (active) return { ok: false, reason: "already-claimed" } as const;
        return { ok: false, reason: "held" } as const;
      }
      const column = claimType === "preparation" ? "preparation_generation" : "delivery_generation";
      const generation = ((row[column] as number) ?? 0) + 1;
      try {
        this.db.run(`
          INSERT INTO proactive_claims (occurrence_id, claim_type, generation, status, dispatched, lease_expires_at, claimed_at)
          VALUES (?, ?, ?, 'active', 0, ?, ?)
        `, [occurrenceKey, CLAIM_CODE[claimType], generation, input.now + input.leaseMs, input.now]);
      } catch (error) {
        // The partial unique index is the last line of defence when another connection claimed the same type
        // between the read above and this insert: report the lost race instead of throwing. The insert runs before
        // the generation bump so a lost race leaves the record untouched.
        if (isUniqueConstraint(error)) return { ok: false, reason: "already-claimed" } as const;
        throw error;
      }
      this.db.run(`UPDATE proactive_candidates SET ${column} = ?, updated_at = ? WHERE occurrence_key = ?`, [generation, input.now, occurrenceKey]);
      const claim = this.activeClaim(occurrenceKey, claimType);
      if (!claim) throw new Error("claim disappeared");
      return { ok: true, claim } as const;
    });
  }

  /** Puts a claimed occurrence on hold. A fenced preparation write: the claim generation must be current. */
  hold(occurrenceKey: string, generation: number, now: number): WriteResult {
    return this.fencedPreparationWrite(occurrenceKey, generation, "hold", now);
  }

  /** Revalidates a held occurrence back to pending. Requires an active preparation claim on the held record. */
  revalidate(occurrenceKey: string, generation: number, now: number): WriteResult {
    return this.fencedPreparationWrite(occurrenceKey, generation, "revalidate", now);
  }

  /** Settles a preparation claim with a terminal outcome. `would_deliver` is the terminal shadow outcome. */
  settlePreparation(occurrenceKey: string, generation: number, outcome: PreparationOutcome, now: number): WriteResult {
    return this.transaction(() => {
      const fence = this.checkFence(occurrenceKey, "preparation", generation);
      if (!fence.ok) return fence;
      if (admitSettlement(0, 0, STATE_CODE[outcome]) !== 1) return { ok: false, reason: "illegal-transition" } as const;
      const row = this.rowByKey(occurrenceKey)!;
      const next = nextCandidateState(row.state as number, outcome satisfies CandidateEvent);
      if (next !== STATE_CODE[outcome]) return { ok: false, reason: "illegal-transition" } as const;
      this.db.run("UPDATE proactive_claims SET status = 'completed', closed_at = ? WHERE occurrence_id = ? AND claim_type = 0 AND generation = ?",
        [now, occurrenceKey, generation]);
      this.db.run(`UPDATE proactive_candidates SET state = ?, outcome = ?, updated_at = ?, terminal_at = ? WHERE occurrence_key = ?`,
        [next, outcome, now, now, occurrenceKey]);
      return { ok: true, candidate: this.requireCandidate(occurrenceKey) } as const;
    });
  }

  /** Marks a delivery claim as possibly dispatched. After this, a crash makes the occurrence `unknown`. */
  markDispatched(occurrenceKey: string, generation: number, now: number): WriteResult {
    return this.transaction(() => {
      const fence = this.checkFence(occurrenceKey, "delivery", generation);
      if (!fence.ok) return fence;
      this.db.run("UPDATE proactive_claims SET dispatched = 1 WHERE occurrence_id = ? AND claim_type = 1 AND generation = ?",
        [occurrenceKey, generation]);
      this.db.run("UPDATE proactive_candidates SET updated_at = ? WHERE occurrence_key = ?", [now, occurrenceKey]);
      return { ok: true, candidate: this.requireCandidate(occurrenceKey) } as const;
    });
  }

  /** Settles a delivery claim. `delivered` and `unknown` require the claim to have been marked dispatched. */
  settleDelivery(occurrenceKey: string, generation: number, outcome: DeliveryOutcome, now: number): WriteResult {
    return this.transaction(() => {
      const fence = this.checkFence(occurrenceKey, "delivery", generation);
      if (!fence.ok) return fence;
      const claim = this.db.query("SELECT dispatched FROM proactive_claims WHERE occurrence_id = ? AND claim_type = 1 AND generation = ? AND status = 'active'")
        .get(occurrenceKey, generation) as { dispatched: number } | null;
      if (!claim) return { ok: false, reason: "stale-claim" } as const;
      if (admitSettlement(1, claim.dispatched, STATE_CODE[outcome]) !== 1) return { ok: false, reason: "illegal-transition" } as const;
      const row = this.rowByKey(occurrenceKey)!;
      const next = nextCandidateState(row.state as number, outcome satisfies CandidateEvent);
      if (next !== STATE_CODE[outcome]) return { ok: false, reason: "illegal-transition" } as const;
      this.db.run("UPDATE proactive_claims SET status = 'completed', closed_at = ? WHERE occurrence_id = ? AND claim_type = 1 AND generation = ?",
        [now, occurrenceKey, generation]);
      this.db.run(`UPDATE proactive_candidates SET state = ?, outcome = ?, updated_at = ?, terminal_at = ? WHERE occurrence_key = ?`,
        [next, outcome, now, now, occurrenceKey]);
      return { ok: true, candidate: this.requireCandidate(occurrenceKey) } as const;
    });
  }

  /**
   * Restart recovery: every active claim whose lease has expired is reclaimed. A preparation claim or an
   * undispatched delivery claim is released so a new claim may take the occurrence; a possibly dispatched delivery
   * claim turns the occurrence `unknown` and is never retried automatically.
   */
  recoverExpired(now: number): RecoveryRecord[] {
    return this.transaction(() => {
      const rows = this.db.query("SELECT * FROM proactive_claims WHERE status = 'active' AND lease_expires_at <= ? ORDER BY occurrence_id, claim_type, generation")
        .all(now) as Array<Record<string, unknown>>;
      const recovered: RecoveryRecord[] = [];
      for (const row of rows) {
        const occurrenceKey = row.occurrence_id as string;
        const claimType = (row.claim_type as number) === 1 ? "delivery" : "preparation";
        const generation = row.generation as number;
        const candidate = this.rowByKey(occurrenceKey);
        if (!candidate) continue;
        const decision = recoveryDecision(row.claim_type as number, row.dispatched as number, 1);
        // A terminal occurrence keeps its recorded state, outcome and terminal time: a leftover active claim on an
        // already-settled occurrence (both claims were active and one settled before the crash) is closed, never
        // allowed to overwrite the terminal record.
        const rewrites = recoveryRewritesCandidate(candidate.state as number) === 1;
        if (decision === 1) {
          this.db.run("UPDATE proactive_claims SET status = 'released', closed_at = ? WHERE occurrence_id = ? AND claim_type = ? AND generation = ?",
            [now, occurrenceKey, row.claim_type as number, generation]);
          if (rewrites) this.db.run("UPDATE proactive_candidates SET updated_at = ? WHERE occurrence_key = ?", [now, occurrenceKey]);
          recovered.push({ occurrenceKey, claimType, generation, action: "released" });
        } else if (decision === 2) {
          this.db.run("UPDATE proactive_claims SET status = 'unknown', closed_at = ? WHERE occurrence_id = ? AND claim_type = ? AND generation = ?",
            [now, occurrenceKey, row.claim_type as number, generation]);
          if (rewrites) {
            const next = nextCandidateState(candidate.state as number, "unknown" satisfies CandidateEvent);
            this.db.run(`UPDATE proactive_candidates SET state = ?, outcome = 'unknown', updated_at = ?, terminal_at = ? WHERE occurrence_key = ?`,
              [next, now, now, occurrenceKey]);
          }
          recovered.push({ occurrenceKey, claimType, generation, action: "unknown" });
        }
      }
      return recovered;
    });
  }

  /** Retention: drops terminal occurrences past the age limit and trims to the terminal row cap. */
  prune(now: number): number {
    return this.transaction(() => {
      const cutoff = now - this.retentionMs;
      const old = this.db.query("SELECT occurrence_key FROM proactive_candidates WHERE terminal_at IS NOT NULL AND terminal_at <= ?")
        .all(cutoff) as Array<{ occurrence_key: string }>;
      for (const { occurrence_key } of old) this.deleteOccurrence(occurrence_key);
      const count = (this.db.query("SELECT COUNT(*) AS count FROM proactive_candidates WHERE terminal_at IS NOT NULL").get() as { count: number }).count;
      let removed = old.length;
      if (count > this.maxTerminalRows) {
        const excess = this.db.query("SELECT occurrence_key FROM proactive_candidates WHERE terminal_at IS NOT NULL ORDER BY terminal_at, occurrence_key LIMIT ?")
          .all(count - this.maxTerminalRows) as Array<{ occurrence_key: string }>;
        for (const { occurrence_key } of excess) this.deleteOccurrence(occurrence_key);
        removed += excess.length;
      }
      return removed;
    });
  }

  private deleteOccurrence(occurrenceKey: string): void {
    this.db.run("DELETE FROM proactive_claims WHERE occurrence_id = ?", [occurrenceKey]);
    this.db.run("DELETE FROM proactive_candidates WHERE occurrence_key = ?", [occurrenceKey]);
  }

  /**
   * A hold keeps the preparation claim active (same generation), so the same claimant revalidates the held record
   * back to pending with its own generation. A claimant that crashes while holding loses its lease and the
   * occurrence is reclaimed by a new claim.
   */
  private fencedPreparationWrite(occurrenceKey: string, generation: number, event: "hold" | "revalidate", now: number): WriteResult {
    return this.transaction(() => {
      const fence = this.checkFence(occurrenceKey, "preparation", generation);
      if (!fence.ok) return fence;
      const row = this.rowByKey(occurrenceKey)!;
      const state = row.state as number;
      if (event === "revalidate" && state !== 1) return { ok: false, reason: "illegal-transition" } as const;
      const next = nextCandidateState(state, event);
      if (next === state && event === "hold") return { ok: false, reason: "illegal-transition" } as const;
      this.db.run("UPDATE proactive_candidates SET state = ?, updated_at = ? WHERE occurrence_key = ?", [next, now, occurrenceKey]);
      return { ok: true, candidate: this.requireCandidate(occurrenceKey) } as const;
    });
  }

  private checkFence(occurrenceKey: string, claimType: ClaimType, generation: number): { ok: true } | { ok: false; reason: "not-found" | "stale-claim" | "terminal" } {
    const row = this.rowByKey(occurrenceKey);
    if (!row) return { ok: false, reason: "not-found" };
    const state = row.state as number;
    const active = this.activeClaim(occurrenceKey, claimType);
    const current = active?.generation ?? (claimType === "preparation" ? row.preparation_generation as number : row.delivery_generation as number);
    if (admitFencedWrite(current, generation, active ? 1 : 0, state) !== 1) {
      if (state >= 2) return { ok: false, reason: "terminal" };
      return { ok: false, reason: "stale-claim" };
    }
    return { ok: true };
  }

  private rowByKey(occurrenceKey: string): Record<string, unknown> | null {
    return this.db.query("SELECT * FROM proactive_candidates WHERE occurrence_key = ?").get(occurrenceKey) as Record<string, unknown> | null;
  }

  private requireCandidate(occurrenceKey: string): ProactiveCandidate {
    const row = this.rowByKey(occurrenceKey);
    if (!row) throw new Error(`proactive candidate disappeared: ${occurrenceKey}`);
    return mapCandidate(row);
  }

  private transaction<T>(callback: () => T): T {
    // BEGIN IMMEDIATE: every transaction here writes, so take the write lock up front and let a concurrent
    // claimant wait for the winner's commit (busy_timeout) and then see its active claim, instead of both reading
    // "no active claim" and racing into the partial unique index.
    return this.db.transaction(callback).immediate();
  }

  private ensureSchema(): void {
    this.db.run(`CREATE TABLE IF NOT EXISTS proactive_candidates (
      id TEXT PRIMARY KEY,
      occurrence_key TEXT NOT NULL UNIQUE,
      agent_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      trigger_kind TEXT NOT NULL,
      owner_generation INTEGER NOT NULL,
      candidate_revision INTEGER NOT NULL,
      source_version INTEGER NOT NULL,
      state INTEGER NOT NULL,
      preparation_generation INTEGER NOT NULL DEFAULT 0,
      delivery_generation INTEGER NOT NULL DEFAULT 0,
      prepared_summary TEXT NOT NULL,
      why_now TEXT NOT NULL,
      origin_kind TEXT NOT NULL,
      origin_ref TEXT NOT NULL,
      decision_needed TEXT,
      outcome TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      terminal_at INTEGER
    )`);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_proactive_terminal ON proactive_candidates(terminal_at)");
    this.db.run(`CREATE TABLE IF NOT EXISTS proactive_claims (
      occurrence_id TEXT NOT NULL,
      claim_type INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      status TEXT NOT NULL,
      dispatched INTEGER NOT NULL DEFAULT 0,
      lease_expires_at INTEGER NOT NULL,
      claimed_at INTEGER NOT NULL,
      closed_at INTEGER,
      PRIMARY KEY(occurrence_id, claim_type, generation)
    )`);
    this.db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_proactive_active_claim ON proactive_claims(occurrence_id, claim_type) WHERE status = 'active'");
  }
}

function mapCandidate(row: Record<string, unknown>): ProactiveCandidate {
  return {
    id: row.id as string,
    occurrenceKey: row.occurrence_key as string,
    agentId: row.agent_id as string,
    channel: row.channel as string,
    triggerKind: row.trigger_kind as string,
    ownerGeneration: row.owner_generation as number,
    candidateRevision: row.candidate_revision as number,
    sourceVersion: row.source_version as number,
    state: STATE_NAME[row.state as number] ?? "pending",
    preparationGeneration: row.preparation_generation as number,
    deliveryGeneration: row.delivery_generation as number,
    preparedSummary: row.prepared_summary as string,
    whyNow: row.why_now as string,
    origin: { kind: row.origin_kind as "message" | "job", ref: row.origin_ref as string },
    decisionNeeded: (row.decision_needed as string | null) ?? null,
    outcome: (row.outcome as CandidateStateName | null) ?? null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
    terminalAt: (row.terminal_at as number | null) ?? null,
  };
}

/** A SQLite unique-constraint violation: the row this statement tried to add already exists. */
function isUniqueConstraint(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY";
}

function mapClaim(row: Record<string, unknown>): ProactiveClaim {
  return {
    occurrenceKey: row.occurrence_id as string,
    claimType: (row.claim_type as number) === 1 ? "delivery" : "preparation",
    generation: row.generation as number,
    status: row.status as ProactiveClaim["status"],
    dispatched: Boolean(row.dispatched),
    leaseExpiresAt: row.lease_expires_at as number,
    claimedAt: row.claimed_at as number,
    closedAt: (row.closed_at as number | null) ?? null,
  };
}
