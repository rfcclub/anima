/**
 * Shadow delivery of the proactive background trial (#1345): recheck a prepared candidate against the current
 * state and record what would have happened. Nothing reaches the owner. There is no send adapter, no channel
 * handle and no provider receipt path in this file, and a shadow result lives in its own ledger table that never
 * touches the candidate state, so it can never be read as sent, whatever mode the config has later.
 *
 * The decisions are the gdp-wired rules in `proactive-shadow-rules.ts`. The ledger runs them at two serialized
 * boundaries: the handoff (`claimShadow`) and a second fence immediately before recording (`recordShadow`). Both
 * read the owner-activity generation from the same SQLite store the Telegram ingress hook writes, so owner
 * activity that lands between the two steps suppresses the record.
 *
 * A held candidate stays held and is reported. Deferred scheduling is not part of this slice.
 */

import type { ProactiveLedger, ShadowAggregates, ShadowFacts, ShadowPolicy, ShadowRecord } from "./proactive-ledger";
import { parseProactiveTriggerConfig } from "./proactive-trigger-config";

export const DEFAULT_SHADOW_LEASE_MS = 60_000;

/** The facts that live outside the ledger. Read fresh at the handoff and again before recording. */
export interface ShadowFactsSource {
  read(candidate: { occurrenceKey: string; agentId: string; channel: string }): Promise<ShadowFacts>;
}

export interface ShadowDeliveryOptions {
  ledger: ProactiveLedger;
  /** Raw operator config, the same object as the idle trigger's. Shadow runs only with `shadowDelivery: true`. */
  config: unknown;
  facts: ShadowFactsSource;
  clock?: { now(): number };
  /** Cancels the recheck. A cancellation before recording is recorded as suppressed. */
  signal?: AbortSignal;
  leaseMs?: number;
  log?: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

export type ShadowReport =
  | { ran: false; reason: string }
  | { ran: true; record: ShadowRecord };

export class ProactiveShadowDelivery {
  readonly enabled: boolean;
  private readonly policy: ShadowPolicy | null;

  constructor(private readonly options: ShadowDeliveryOptions) {
    const parsed = parseProactiveTriggerConfig(options.config);
    const config = parsed.ok && parsed.enabled ? parsed.config : null;
    this.policy = config && config.shadowDelivery
      ? { enabled: true, agentId: config.agentId, channel: config.channel, allowedHours: config.allowedHours, timezone: config.timezone }
      : null;
    this.enabled = this.policy !== null;
  }

  /** Rechecks one prepared candidate and records its shadow result. Never sends and never retries by itself. */
  async process(occurrenceKey: string): Promise<ShadowReport> {
    const policy = this.policy;
    if (!policy) return { ran: false, reason: "disabled" };
    const { ledger } = this.options;
    const clock = this.options.clock ?? Date;
    const candidate = ledger.get(occurrenceKey);
    if (!candidate) return { ran: false, reason: "not-found" };
    const scope = { occurrenceKey, agentId: candidate.agentId, channel: candidate.channel };

    const handoffFacts = await this.readFacts(scope);
    if (!handoffFacts) return { ran: false, reason: "facts-unavailable" };
    const claim = ledger.claimShadow(occurrenceKey, policy, handoffFacts, { now: clock.now(), leaseMs: this.options.leaseMs ?? DEFAULT_SHADOW_LEASE_MS });
    if (!claim.ok) return { ran: false, reason: claim.reason };
    if (claim.kind === "recorded") return this.done(claim.record);

    // The second read is the fence: facts are read again and the ledger re-reads owner activity in its transaction.
    const fenceFacts = await this.readFacts(scope);
    if (!fenceFacts) return { ran: false, reason: "facts-unavailable" };
    const recorded = ledger.recordShadow(occurrenceKey, claim.claim.generation, policy, fenceFacts, {
      now: clock.now(),
      cancelled: this.options.signal?.aborted === true,
    });
    if (!recorded.ok) return { ran: false, reason: recorded.reason };
    return this.done(recorded.record);
  }

  private async readFacts(scope: { occurrenceKey: string; agentId: string; channel: string }): Promise<ShadowFacts | null> {
    try {
      return await this.options.facts.read(scope);
    } catch {
      return null;
    }
  }

  private done(record: ShadowRecord): ShadowReport {
    this.options.log?.("info", "proactive shadow delivery recorded", {
      type: "proactive_shadow_recorded",
      occurrenceKey: record.occurrenceKey,
      result: record.result,
      detail: record.detail,
    });
    return { ran: true, record };
  }
}

export interface OperatorPrincipal {
  id: string;
}

export type ShadowReadResult =
  | { ok: false; reason: "unauthorized" }
  | { ok: true; aggregates: ShadowAggregates; records?: readonly ShadowRecord[] };

/**
 * The operator read boundary (the API a CLI or an HTTP handler calls). The caller must pass an authorizer the host
 * owns; without a principal it accepts, a read is refused. By default only counts and token cost are returned.
 * `detail: true` adds occurrence keys, results and reason codes, never candidate text.
 */
export function readShadowResults(
  ledger: ProactiveLedger,
  principal: OperatorPrincipal | null | undefined,
  authorize: (principal: OperatorPrincipal) => boolean,
  options: { detail?: boolean; limit?: number; scope?: { agentId?: string; channel?: string } } = {},
): ShadowReadResult {
  let allowed = false;
  try {
    allowed = !!principal && authorize(principal) === true;
  } catch {
    allowed = false;
  }
  if (!allowed) return { ok: false, reason: "unauthorized" };
  const aggregates = ledger.shadowAggregates(options.scope);
  if (!options.detail) return { ok: true, aggregates };
  return { ok: true, aggregates, records: ledger.shadowRecords(options.limit ?? 100) };
}
