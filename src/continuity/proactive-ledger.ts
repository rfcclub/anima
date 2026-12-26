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
  IDLE_TRIGGER_KIND,
  insideAllowedHours,
  slotFor,
  type BudgetAmounts,
  type ProactiveTriggerConfig,
} from "./proactive-trigger-config";
import {
  admitOccurrence,
  admitReservation,
  cancelsOnGeneration,
  fitsCap,
  generationIsCurrent,
  isDue,
  pastCooldown,
  settledAmount,
} from "./proactive-trigger-rules";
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
  | "unknown"
  | "cancelled";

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
  cancelled: 10,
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
  /** Why a terminal outcome happened (for example `provider_error` or `parse_failure`), apart from the state. */
  outcomeDetail: string | null;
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
  | "would_deliver"
  | "cancelled";

export type DeliveryOutcome = "delivered" | "unknown";

/** A revised candidate: the content a preparation run wrote. Revision and source version are bumped on write. */
export interface CandidateRevision {
  preparedSummary: string;
  whyNow: string;
  decisionNeeded?: string | null;
  sourceVersion: number;
}

export interface SettleExtras {
  /** Short machine reason kept next to the outcome, so two failures stay apart. */
  detail?: string;
  /** A revised candidate written in the same step as the settlement. Only a `would_deliver` outcome takes it. */
  revision?: CandidateRevision;
}

export interface RecoveryRecord {
  occurrenceKey: string;
  claimType: ClaimType;
  generation: number;
  action: "released" | "unknown";
}

export interface OwnerActivity {
  agentId: string;
  channel: string;
  generation: number;
  lastActivityAt: number;
  cooldownUntil: number;
}

export interface BudgetReservation extends BudgetAmounts {
  occurrenceKey: string;
  status: "reserved" | "settled";
  spent: BudgetAmounts;
  settleReason: string | null;
}

export interface BudgetTotals {
  spent: BudgetAmounts;
  reserved: BudgetAmounts;
  /** Spent plus still reserved: what the caps are checked against. */
  committed: BudgetAmounts;
}

export type AdmitReason =
  | "scope-mismatch"
  | "history-unknown"
  | "stale-generation"
  | "invalid-timezone"
  | "duplicate"
  | "cancelled"
  | "not-due"
  | "cooldown"
  | "outside-hours"
  | "budget-exhausted";

export type AdmitResult =
  | { admitted: true; candidate: ProactiveCandidate; reservation: BudgetAmounts }
  | { admitted: false; reason: AdmitReason; candidate?: ProactiveCandidate };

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
    return this.transaction(() => this.createOrGetInner(input));
  }

  private createOrGetInner(input: CandidateInput, initialState = 0): CreateOrGetResult {
    const occurrenceKey = input.occurrenceKey ?? occurrenceKeyFor({ ...input, slot: `${input.origin.kind}:${input.origin.ref}` });
    const preparedSummary = boundText(input.preparedSummary, "preparedSummary");
    const whyNow = boundText(input.whyNow, "whyNow");
    const decisionNeeded = input.decisionNeeded == null ? null : boundText(input.decisionNeeded, "decisionNeeded");
    const existing = this.rowByKey(occurrenceKey);
    if (existing) {
      if (existing.agent_id !== input.agentId || existing.channel !== input.channel || existing.trigger_kind !== input.triggerKind) {
        return { ok: false, reason: "scope-conflict" } as const;
      }
      return { ok: true, candidate: mapCandidate(existing), created: false } as const;
    }
    const id = crypto.randomUUID();
    const terminal = initialState >= 2;
    this.db.run(`
      INSERT INTO proactive_candidates (
        id, occurrence_key, agent_id, channel, trigger_kind, owner_generation, candidate_revision, source_version,
        state, prepared_summary, why_now, origin_kind, origin_ref, decision_needed, outcome, created_at, updated_at, terminal_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, occurrenceKey, input.agentId, input.channel, input.triggerKind, input.ownerGeneration, input.candidateRevision,
      input.sourceVersion, initialState, preparedSummary, whyNow, input.origin.kind, input.origin.ref, decisionNeeded,
      terminal ? STATE_NAME[initialState] : null, input.now, input.now, terminal ? input.now : null]);
    return { ok: true, candidate: this.requireCandidate(occurrenceKey), created: true } as const;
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

  /**
   * Settles a preparation claim with a terminal outcome. `would_deliver` is the terminal shadow outcome. When the
   * occurrence holds a budget reservation it is settled in the same step: a reported `usage` is charged (capped at
   * the reservation) and the rest is released; without a report the whole reservation counts as spent.
   */
  settlePreparation(
    occurrenceKey: string,
    generation: number,
    outcome: PreparationOutcome,
    now: number,
    usage?: BudgetAmounts,
    extras: SettleExtras = {},
  ): WriteResult {
    return this.transaction(() => {
      const fence = this.checkFence(occurrenceKey, "preparation", generation);
      if (!fence.ok) return fence;
      if (extras.revision && outcome !== "would_deliver") return { ok: false, reason: "illegal-transition" } as const;
      const detail = extras.detail === undefined ? null : boundText(extras.detail, "detail");
      if (extras.revision) this.writeRevision(occurrenceKey, extras.revision, now);
      if (admitSettlement(0, 0, STATE_CODE[outcome]) !== 1) return { ok: false, reason: "illegal-transition" } as const;
      const row = this.rowByKey(occurrenceKey)!;
      const next = nextCandidateState(row.state as number, outcome satisfies CandidateEvent);
      if (next !== STATE_CODE[outcome]) return { ok: false, reason: "illegal-transition" } as const;
      this.db.run("UPDATE proactive_claims SET status = 'completed', closed_at = ? WHERE occurrence_id = ? AND claim_type = 0 AND generation = ?",
        [now, occurrenceKey, generation]);
      this.db.run(`UPDATE proactive_candidates SET state = ?, outcome = ?, outcome_detail = ?, updated_at = ?, terminal_at = ? WHERE occurrence_key = ?`,
        [next, outcome, detail, now, now, occurrenceKey]);
      this.settleReservation(occurrenceKey, usage, now, outcome);
      return { ok: true, candidate: this.requireCandidate(occurrenceKey) } as const;
    });
  }

  /**
   * Writes a revised candidate under the preparation claim: the summary, the reason, the decision needed and the
   * source version change, and the candidate revision goes up by one. A fenced write: a stale or missing claim and
   * a terminal occurrence are refused, and the record stays as it was.
   */
  reviseCandidate(occurrenceKey: string, generation: number, revision: CandidateRevision, now: number): WriteResult {
    return this.transaction(() => {
      const fence = this.checkFence(occurrenceKey, "preparation", generation);
      if (!fence.ok) return fence;
      this.writeRevision(occurrenceKey, revision, now);
      return { ok: true, candidate: this.requireCandidate(occurrenceKey) } as const;
    });
  }

  private writeRevision(occurrenceKey: string, revision: CandidateRevision, now: number): void {
    const preparedSummary = boundText(revision.preparedSummary, "preparedSummary");
    const whyNow = boundText(revision.whyNow, "whyNow");
    const decisionNeeded = revision.decisionNeeded == null ? null : boundText(revision.decisionNeeded, "decisionNeeded");
    this.db.run(`UPDATE proactive_candidates SET prepared_summary = ?, why_now = ?, decision_needed = ?, source_version = ?,
      candidate_revision = candidate_revision + 1, updated_at = ? WHERE occurrence_key = ?`,
    [preparedSummary, whyNow, decisionNeeded, revision.sourceVersion, now, occurrenceKey]);
  }

  /**
   * Records an authenticated owner activity (a message or an owner-initiated callback) for one agent and channel:
   * the generation moves up by one, and every pending or held occurrence of an older generation is cancelled in the
   * same step, so a new generation never leaves a stale pending row behind. Never call it for anything the ingress
   * boundary did not authenticate as the owner.
   */
  recordOwnerActivity(scope: { agentId: string; channel: string }, now: number): { generation: number; cancelled: string[] } {
    return this.transaction(() => {
      const previous = this.ownerActivityRow(scope.agentId, scope.channel);
      const generation = (previous?.generation ?? 0) + 1;
      const lastActivityAt = Math.max(now, previous?.lastActivityAt ?? now);
      this.db.run(`
        INSERT INTO proactive_owner_activity (agent_id, channel, generation, last_activity_at, cooldown_until)
        VALUES (?, ?, ?, ?, 0)
        ON CONFLICT(agent_id, channel) DO UPDATE SET generation = excluded.generation, last_activity_at = excluded.last_activity_at
      `, [scope.agentId, scope.channel, generation, lastActivityAt]);
      const open = this.db.query("SELECT occurrence_key, state, owner_generation FROM proactive_candidates WHERE agent_id = ? AND channel = ? AND state <= 1")
        .all(scope.agentId, scope.channel) as Array<{ occurrence_key: string; state: number; owner_generation: number }>;
      const cancelled: string[] = [];
      for (const row of open) {
        if (cancelsOnGeneration(row.state, row.owner_generation, generation) !== 1) continue;
        this.cancelInner(row.occurrence_key, now, undefined);
        cancelled.push(row.occurrence_key);
      }
      return { generation, cancelled };
    });
  }

  /** The persisted owner activity of one agent and channel, or null before the first recorded event. */
  ownerActivity(agentId: string, channel: string): OwnerActivity | null {
    return this.ownerActivityRow(agentId, channel);
  }

  /**
   * Cancels a pending or held occurrence and settles its budget. Without a `usage` report the reservation counts as
   * spent in full when any run was ever claimed for the occurrence (the run may have used it), and is released in
   * full when none was.
   */
  cancelOccurrence(occurrenceKey: string, now: number, usage?: BudgetAmounts): WriteResult {
    return this.transaction(() => {
      const row = this.rowByKey(occurrenceKey);
      if (!row) return { ok: false, reason: "not-found" } as const;
      if ((row.state as number) >= 2) return { ok: false, reason: "terminal" } as const;
      this.cancelInner(occurrenceKey, now, usage);
      return { ok: true, candidate: this.requireCandidate(occurrenceKey) } as const;
    });
  }

  /** The budget reservation of one occurrence, or null when it never held one. */
  reservation(occurrenceKey: string): BudgetReservation | null {
    const row = this.db.query("SELECT * FROM proactive_budget WHERE occurrence_key = ?").get(occurrenceKey) as Record<string, unknown> | null;
    return row ? mapReservation(row) : null;
  }

  /** Lifetime budget of one agent and channel: what is spent, what is still reserved, and both together. */
  budgetTotals(agentId: string, channel: string): BudgetTotals {
    const row = this.db.query(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'settled' THEN spent_calls ELSE 0 END), 0) AS spent_calls,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN spent_tokens ELSE 0 END), 0) AS spent_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN spent_time_ms ELSE 0 END), 0) AS spent_time_ms,
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN calls ELSE 0 END), 0) AS held_calls,
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN tokens ELSE 0 END), 0) AS held_tokens,
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN time_ms ELSE 0 END), 0) AS held_time_ms
      FROM proactive_budget WHERE agent_id = ? AND channel = ?
    `).get(agentId, channel) as Record<string, number>;
    const spent = { calls: row.spent_calls, tokens: row.spent_tokens, timeMs: row.spent_time_ms };
    const reserved = { calls: row.held_calls, tokens: row.held_tokens, timeMs: row.held_time_ms };
    return {
      spent,
      reserved,
      committed: { calls: spent.calls + reserved.calls, tokens: spent.tokens + reserved.tokens, timeMs: spent.timeMs + reserved.timeMs },
    };
  }

  /**
   * Decides, in one transaction, whether the idle trigger admits an occurrence now. The decision is
   * `admitOccurrence` over flags read from the persisted owner activity, the cooldown and the budget; on admission
   * the occurrence, its budget reservation and the cooldown are written in the same step, so no reservation exists
   * without an admission and none is made after cancellation or exhaustion. A duplicate tick reuses the key.
   */
  admitIdle(config: ProactiveTriggerConfig, input: { agentId: string; channel: string; observedGeneration: number; now: number }): AdmitResult {
    return this.transaction(() => {
      const { now } = input;
      const scopeMatch = input.agentId === config.agentId && input.channel === config.channel ? 1 : 0;
      if (scopeMatch !== 1) return { admitted: false, reason: "scope-mismatch" } as const;
      const activity = this.ownerActivityRow(config.agentId, config.channel);
      const historyKnown = activity && activity.generation >= 1 && Number.isFinite(activity.lastActivityAt) ? 1 : 0;
      if (!activity || historyKnown !== 1) return { admitted: false, reason: "history-unknown" } as const;
      const generationCurrent = generationIsCurrent(input.observedGeneration, activity.generation);
      if (generationCurrent !== 1) return { admitted: false, reason: "stale-generation" } as const;
      const slot = slotFor(now, config);
      if (slot === null) return { admitted: false, reason: "invalid-timezone" } as const;
      const origin = { kind: "job", ref: `owner-generation:${activity.generation}` } as const;
      const occurrenceKey = occurrenceKeyFor({
        agentId: config.agentId,
        channel: config.channel,
        triggerKind: IDLE_TRIGGER_KIND,
        origin,
        slot,
      });
      const existing = this.rowByKey(occurrenceKey);
      const cancelled = existing && (existing.state as number) === STATE_CODE.cancelled ? 1 : 0;
      if (existing) {
        return { admitted: false, reason: cancelled ? "cancelled" : "duplicate", candidate: mapCandidate(existing) } as const;
      }
      const due = isDue(historyKnown, now, activity.lastActivityAt, config.idleMs);
      const cooldownPast = pastCooldown(now, activity.cooldownUntil);
      const hours = insideAllowedHours(now, config) ? 1 : 0;
      const totals = this.budgetTotals(config.agentId, config.channel).committed;
      const fits = admitReservation(
        fitsCap(totals.calls, config.perOccurrence.calls, config.caps.calls),
        fitsCap(totals.tokens, config.perOccurrence.tokens, config.caps.tokens),
        fitsCap(totals.timeMs, config.perOccurrence.timeMs, config.caps.timeMs),
      );
      const decide = (budgetFits: number) =>
        admitOccurrence(1, scopeMatch, generationCurrent, due, cooldownPast, hours, budgetFits, cancelled);
      const candidateInput: CandidateInput = {
        agentId: config.agentId,
        channel: config.channel,
        triggerKind: IDLE_TRIGGER_KIND,
        occurrenceKey,
        ownerGeneration: activity.generation,
        candidateRevision: 1,
        sourceVersion: 1,
        preparedSummary: "",
        whyNow: `the owner has been silent for the configured idle interval since generation ${activity.generation}`,
        origin,
        now,
      };
      if (decide(fits) !== 1) {
        if (decide(1) === 1) {
          // Everything but the budget held: record the refusal once, so a repeated tick in this slot reuses it.
          const created = this.createOrGetInner(candidateInput, STATE_CODE.budget_blocked);
          return { admitted: false, reason: "budget-exhausted", ...(created.ok ? { candidate: created.candidate } : {}) } as const;
        }
        if (due !== 1) return { admitted: false, reason: "not-due" } as const;
        if (cooldownPast !== 1) return { admitted: false, reason: "cooldown" } as const;
        return { admitted: false, reason: "outside-hours" } as const;
      }
      const created = this.createOrGetInner(candidateInput);
      if (!created.ok) return { admitted: false, reason: "duplicate" } as const;
      this.db.run(`
        INSERT INTO proactive_budget (occurrence_key, agent_id, channel, calls, tokens, time_ms, status, reserved_at)
        VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?)
      `, [occurrenceKey, config.agentId, config.channel, config.perOccurrence.calls, config.perOccurrence.tokens,
        config.perOccurrence.timeMs, now]);
      this.db.run("UPDATE proactive_owner_activity SET cooldown_until = ? WHERE agent_id = ? AND channel = ?",
        [now + config.cooldownMs, config.agentId, config.channel]);
      return { admitted: true, candidate: created.candidate, reservation: { ...config.perOccurrence } } as const;
    });
  }

  private ownerActivityRow(agentId: string, channel: string): OwnerActivity | null {
    const row = this.db.query("SELECT * FROM proactive_owner_activity WHERE agent_id = ? AND channel = ?")
      .get(agentId, channel) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      agentId: row.agent_id as string,
      channel: row.channel as string,
      generation: row.generation as number,
      lastActivityAt: row.last_activity_at as number,
      cooldownUntil: row.cooldown_until as number,
    };
  }

  private cancelInner(occurrenceKey: string, now: number, usage: BudgetAmounts | undefined): void {
    const everClaimed = (this.db.query("SELECT COUNT(*) AS count FROM proactive_claims WHERE occurrence_id = ?").get(occurrenceKey) as { count: number }).count > 0;
    this.db.run("UPDATE proactive_claims SET status = 'released', closed_at = ? WHERE occurrence_id = ? AND status = 'active'", [now, occurrenceKey]);
    this.db.run("UPDATE proactive_candidates SET state = ?, outcome = 'cancelled', updated_at = ?, terminal_at = ? WHERE occurrence_key = ?",
      [nextCandidateState(0, "cancelled"), now, now, occurrenceKey]);
    this.settleReservation(occurrenceKey, usage ?? (everClaimed ? undefined : { calls: 0, tokens: 0, timeMs: 0 }), now, "cancelled");
  }

  /** Settles an open reservation once. Unknown usage (undefined) counts as spent in full. */
  private settleReservation(occurrenceKey: string, usage: BudgetAmounts | undefined, now: number, reason: string): void {
    const row = this.db.query("SELECT * FROM proactive_budget WHERE occurrence_key = ? AND status = 'reserved'").get(occurrenceKey) as Record<string, unknown> | null;
    if (!row) return;
    const known = usage ? 1 : 0;
    const spent = {
      calls: settledAmount(row.calls as number, usage?.calls ?? 0, known),
      tokens: settledAmount(row.tokens as number, usage?.tokens ?? 0, known),
      timeMs: settledAmount(row.time_ms as number, usage?.timeMs ?? 0, known),
    };
    this.db.run(`UPDATE proactive_budget SET status = 'settled', spent_calls = ?, spent_tokens = ?, spent_time_ms = ?, settle_reason = ?, settled_at = ?
      WHERE occurrence_key = ?`, [spent.calls, spent.tokens, spent.timeMs, reason, now, occurrenceKey]);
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
          const holdsBudget = this.db.query("SELECT 1 AS held FROM proactive_budget WHERE occurrence_key = ? AND status = 'reserved'").get(occurrenceKey) != null;
          if (rewrites && holdsBudget && (row.claim_type as number) === 0) {
            // A crashed preparation run that held a budget reservation: its usage is unknown, so the reservation
            // counts as spent in full, and the occurrence ends failed instead of being reclaimed without budget.
            this.db.run("UPDATE proactive_candidates SET state = ?, outcome = 'failed', updated_at = ?, terminal_at = ? WHERE occurrence_key = ?",
              [nextCandidateState(candidate.state as number, "failed" satisfies CandidateEvent), now, now, occurrenceKey]);
            this.settleReservation(occurrenceKey, undefined, now, "crashed");
          } else if (rewrites) {
            this.db.run("UPDATE proactive_candidates SET updated_at = ? WHERE occurrence_key = ?", [now, occurrenceKey]);
          }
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
    const columns = this.db.query("PRAGMA table_info(proactive_candidates)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "outcome_detail")) this.db.run("ALTER TABLE proactive_candidates ADD COLUMN outcome_detail TEXT");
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
    this.db.run(`CREATE TABLE IF NOT EXISTS proactive_owner_activity (
      agent_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      generation INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL,
      cooldown_until INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(agent_id, channel)
    )`);
    // Budget rows outlive their occurrence on purpose: retention drops terminal candidates but a lifetime cap
    // must keep counting what they spent. The cap bounds the row count, since every reservation holds at least one call.
    this.db.run(`CREATE TABLE IF NOT EXISTS proactive_budget (
      occurrence_key TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      calls INTEGER NOT NULL,
      tokens INTEGER NOT NULL,
      time_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      spent_calls INTEGER NOT NULL DEFAULT 0,
      spent_tokens INTEGER NOT NULL DEFAULT 0,
      spent_time_ms INTEGER NOT NULL DEFAULT 0,
      settle_reason TEXT,
      reserved_at INTEGER NOT NULL,
      settled_at INTEGER
    )`);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_proactive_budget_scope ON proactive_budget(agent_id, channel)");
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
    outcomeDetail: (row.outcome_detail as string | null) ?? null,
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

function mapReservation(row: Record<string, unknown>): BudgetReservation {
  return {
    occurrenceKey: row.occurrence_key as string,
    calls: row.calls as number,
    tokens: row.tokens as number,
    timeMs: row.time_ms as number,
    status: row.status as "reserved" | "settled",
    spent: { calls: row.spent_calls as number, tokens: row.spent_tokens as number, timeMs: row.spent_time_ms as number },
    settleReason: (row.settle_reason as string | null) ?? null,
  };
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
