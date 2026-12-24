/**
 * Guarded blocker decisions (rfcclub/anima#828), first slice: a fake-only decision contract, snapshot validation and
 * observe-only records at one boundary, the blocked work whose cause rules cannot name (`no-progress` and `other`).
 *
 * This module never changes a work. It reads a versioned snapshot of the block, lists the typed actions policy
 * permits, optionally asks a provider-neutral adapter to rank them, validates the answer against that list, and
 * records the outcome as events. Observe-only mode records a valid proposal as `executed: false`; there is no execute
 * mode yet, so a proposal is never run. Every other path (rule-handled classes, timeout, malformed output, unknown
 * action, no evidence, intervention bound) records an explicit fallback reason and leaves the existing #801 raise as
 * the manual path. Escalation itself stays with block-raise.ts, so it is not repeated here.
 */

import { createHash } from "node:crypto";
import { blockNumber, blockReasonClass, type BlockReasonClass } from "./block-raise";
import type { WorkRecord, WorkStore } from "./store";

export const SNAPSHOT_VERSION = 1;

/** Block classes with a deterministic path that must run without a decision call. */
const DETERMINISTIC_CLASSES: ReadonlySet<BlockReasonClass> = new Set([
  "limit", "start-expired", "approval-changed", "actor-mismatch", "fallback-head", "operator",
]);

/** Reasons in class "other" that already have a deterministic path (dirty tree at done, stalled revise job). */
const DETERMINISTIC_REASON = /^(dirty tree at done\b|revise job stalled$)/;

/** Only an unknown cause or a no-progress block is eligible for a decision. */
export function isDecisionEligible(cls: BlockReasonClass, reason?: string | null): boolean {
  if (DETERMINISTIC_CLASSES.has(cls)) return false;
  return !DETERMINISTIC_REASON.test(reason ?? "");
}

export type BlockerActionKind = "diagnose-readonly" | "wait-evidence" | "escalate";

export interface BlockerAction {
  /** Stable within one snapshot: the kind plus the snapshot revision. */
  id: string;
  kind: BlockerActionKind;
}

export interface BlockerSnapshot {
  version: typeof SNAPSHOT_VERSION;
  workId: string;
  repo: string;
  issue: number;
  head: string | null;
  generation: number;
  reasonClass: BlockReasonClass;
  reason: string;
  block: number;
  /** Hash of everything above that identifies one unchanged blocker evidence version. */
  revision: string;
  /** References an adapter may cite; each names a field of this snapshot, never free text. */
  evidenceRefs: string[];
  /** Earlier decision outcomes for this work, newest last. */
  history: Array<{ revision: string; outcome: string; actionId: string | null }>;
}

export interface DecisionRequest {
  snapshot: BlockerSnapshot;
  actions: BlockerAction[];
}

/** What a valid adapter answer holds. Explanation and probabilities exist only when the adapter supports them. */
export interface DecisionProposal {
  actionId: string;
  evidenceRefs: string[];
  explanation?: string;
  probabilities?: Record<string, number>;
}

/** The provider-neutral seam. `decide` returns unvalidated data; it is validated here, never trusted. */
export interface DecisionAdapter {
  readonly name: string;
  readonly supportsExplanation?: boolean;
  readonly supportsProbabilities?: boolean;
  decide(request: DecisionRequest): Promise<unknown>;
}

export type FallbackReason =
  | "rule-handled" | "disabled" | "no-adapter" | "no-evidence" | "no-permitted-action" | "timeout" | "adapter-error"
  | "invalid-response" | "unknown-action" | "unknown-evidence" | "unsupported-field" | "intervention-bound"
  | "dispatch-unresolved";

export function buildSnapshot(
  work: Pick<WorkRecord, "workId" | "repo" | "issue" | "prHead" | "generation" | "blockedReason">,
  events: ReadonlyArray<{ kind: string; detail: unknown }>,
): BlockerSnapshot {
  const reason = work.blockedReason ?? "blocked";
  const reasonClass = blockReasonClass(reason);
  const head = work.prHead?.toLowerCase() ?? null;
  const block = blockNumber(events);
  const revision = createHash("sha256")
    .update(JSON.stringify([SNAPSHOT_VERSION, work.workId, head, work.generation, reasonClass, reason, block]))
    .digest("hex").slice(0, 16);
  const history = events
    .filter((event) => event.kind === OUTCOME)
    .map((event) => d(event))
    .filter((detail) => typeof detail.revision === "string")
    .map((detail) => ({
      revision: String(detail.revision), outcome: String(detail.outcome ?? ""),
      actionId: typeof detail.actionId === "string" ? detail.actionId : null,
    }));
  return {
    version: SNAPSHOT_VERSION, workId: work.workId, repo: work.repo, issue: work.issue, head,
    generation: work.generation, reasonClass, reason, block, revision,
    evidenceRefs: ["reason", "reasonClass", "head", "block", "history"], history,
  };
}

/** The small typed set policy permits for a snapshot. Retry, provider and author changes are not offered. */
export function enumerateActions(snapshot: BlockerSnapshot): BlockerAction[] {
  if (!isDecisionEligible(snapshot.reasonClass, snapshot.reason)) return [];
  const kinds: BlockerActionKind[] = ["diagnose-readonly", "wait-evidence", "escalate"];
  return kinds.map((kind) => ({ id: `${kind}:${snapshot.revision}`, kind }));
}

/** Check an adapter answer against the request. Returns the proposal or the reason it was refused. */
export function validateProposal(
  raw: unknown, request: DecisionRequest, adapter: Pick<DecisionAdapter, "supportsExplanation" | "supportsProbabilities">,
): { ok: true; proposal: DecisionProposal } | { ok: false; reason: FallbackReason } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "invalid-response" };
  const value = raw as Record<string, unknown>;
  if (typeof value.actionId !== "string") return { ok: false, reason: "invalid-response" };
  if (!Array.isArray(value.evidenceRefs) || value.evidenceRefs.some((ref) => typeof ref !== "string")) {
    return { ok: false, reason: "invalid-response" };
  }
  if (!request.actions.some((action) => action.id === value.actionId)) return { ok: false, reason: "unknown-action" };
  const refs = value.evidenceRefs as string[];
  if (refs.length === 0) return { ok: false, reason: "no-evidence" };
  if (refs.some((ref) => !request.snapshot.evidenceRefs.includes(ref))) return { ok: false, reason: "unknown-evidence" };
  const proposal: DecisionProposal = { actionId: value.actionId, evidenceRefs: refs };
  if (value.explanation !== undefined) {
    if (!adapter.supportsExplanation || typeof value.explanation !== "string") return { ok: false, reason: "unsupported-field" };
    proposal.explanation = value.explanation.slice(0, 500);
  }
  if (value.probabilities !== undefined) {
    const p = value.probabilities;
    if (!adapter.supportsProbabilities || !p || typeof p !== "object" || Array.isArray(p) ||
      Object.values(p).some((n) => typeof n !== "number" || !Number.isFinite(n))) {
      return { ok: false, reason: "unsupported-field" };
    }
    proposal.probabilities = p as Record<string, number>;
  }
  return { ok: true, proposal };
}

/** A deterministic adapter for tests and offline pilots: answers with a fixed raw value, or throws. */
export function fakeDecisionAdapter(
  answer: unknown | ((request: DecisionRequest) => unknown | Promise<unknown>),
  options: { name?: string; supportsExplanation?: boolean; supportsProbabilities?: boolean } = {},
): DecisionAdapter & { calls: DecisionRequest[] } {
  const calls: DecisionRequest[] = [];
  return {
    name: options.name ?? "fake",
    ...(options.supportsExplanation ? { supportsExplanation: true } : {}),
    ...(options.supportsProbabilities ? { supportsProbabilities: true } : {}),
    calls,
    async decide(request) {
      calls.push(request);
      return typeof answer === "function" ? (answer as (r: DecisionRequest) => unknown)(request) : answer;
    },
  };
}

const REQUESTED = "blocker-decision-requested";
const OUTCOME = "blocker-decision";

function d(event: { detail: unknown }): Record<string, unknown> {
  return (event.detail ?? {}) as Record<string, unknown>;
}

/** The idempotency identity of one decision: the work, its blocker evidence revision and the intervention number. */
export function decisionKey(snapshot: BlockerSnapshot, intervention: number): string {
  return `blocker-decision:${snapshot.workId}@${snapshot.revision}#${intervention}`;
}

export interface BlockerDecisionDeps {
  store: Pick<WorkStore, "listWorks" | "listEvents" | "appendEvent">;
  /** `off` (default) does nothing; `observe` records proposals and executes none. */
  mode?: "off" | "observe";
  adapter?: DecisionAdapter;
  /** Interventions allowed per unchanged blocker evidence version; the history is read from events, so it survives restart. */
  maxInterventions?: number;
  timeoutMs?: number;
  now?: () => number;
  log?: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
}

export const DEFAULT_MAX_INTERVENTIONS = 1;
export const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * One pass over blocked works. Returns the number of adapter calls made. Never throws for an adapter failure, and
 * never writes anything but decision events.
 */
export async function observeBlockerDecisions(deps: BlockerDecisionDeps): Promise<number> {
  if ((deps.mode ?? "off") === "off") return 0;
  const now = deps.now ?? Date.now;
  const max = deps.maxInterventions ?? DEFAULT_MAX_INTERVENTIONS;
  let calls = 0;
  for (const work of deps.store.listWorks()) {
    if (work.state !== "blocked") continue;
    const events = deps.store.listEvents(work.workId);
    const snapshot = buildSnapshot(work, events);
    if (!isDecisionEligible(snapshot.reasonClass, snapshot.reason)) continue; // deterministic path; no record, no call
    const record = (detail: Record<string, unknown>) => {
      try { deps.store.appendEvent(work.workId, OUTCOME, { ...detail, revision: snapshot.revision, executed: false }); }
      catch (error) {
        deps.log?.("error", "blocker decision could not be recorded", {
          workId: work.workId, error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const requested = events.filter((e) => e.kind === REQUESTED && d(e).revision === snapshot.revision);
    const outcomes = events.filter((e) => e.kind === OUTCOME && d(e).revision === snapshot.revision);
    // A request with no outcome is a dispatch whose result is unknown (crash or lost write). Reconcile it explicitly
    // and never call the adapter again for it.
    const unresolved = requested.filter((e) => !outcomes.some((o) => d(o).key === d(e).key));
    if (unresolved.length > 0) {
      for (const e of unresolved) record({ key: d(e).key, outcome: "fallback", reason: "dispatch-unresolved", actionId: null });
      continue;
    }
    // No gdp-wired law: gdp-wired is declared in package.json but not installed in this tree and no law or seal-gate setup exists to extend,
    // so a law cannot be proven here. The rule is observe-only (it appends decision events, executes nothing) and is covered by example tests.
    // Same evidence seen again at the bound (a repeated poll or a restart): one bound record, no further call; the #801 raise tells the person.
    if (requested.length >= max) {
      const key = `${decisionKey(snapshot, max)}:bound`;
      if (!outcomes.some((o) => d(o).key === key)) record({ key, outcome: "fallback", reason: "intervention-bound", actionId: null });
      continue;
    }
    const intervention = requested.length + 1;
    const key = decisionKey(snapshot, intervention);
    const actions = enumerateActions(snapshot);
    if (!deps.adapter) { record({ key, outcome: "fallback", reason: "no-adapter", actionId: null }); continue; }
    if (actions.length === 0) { record({ key, outcome: "fallback", reason: "no-permitted-action", actionId: null }); continue; }
    // Written before the call, so a crash after dispatch leaves a request that reconciliation above finds.
    deps.store.appendEvent(work.workId, REQUESTED, { key, revision: snapshot.revision, adapter: deps.adapter.name });
    const request: DecisionRequest = { snapshot, actions };
    const started = now();
    calls += 1;
    let raw: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      raw = await Promise.race([
        deps.adapter.decide(request),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      const timedOut = error instanceof Error && error.message === "timeout";
      record({ key, outcome: "fallback", reason: timedOut ? "timeout" : "adapter-error", actionId: null, latencyMs: now() - started });
      continue;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const checked = validateProposal(raw, request, deps.adapter);
    if (!checked.ok) { record({ key, outcome: "fallback", reason: checked.reason, actionId: null, latencyMs: now() - started }); continue; }
    record({
      key, outcome: "proposed", actionId: checked.proposal.actionId, evidenceRefs: checked.proposal.evidenceRefs,
      ...(checked.proposal.explanation ? { explanation: checked.proposal.explanation } : {}),
      ...(checked.proposal.probabilities ? { probabilities: checked.proposal.probabilities } : {}),
      latencyMs: now() - started,
    });
  }
  return calls;
}

export interface DecisionReport {
  decisions: number;
  proposed: number;
  fallbacks: Record<string, number>;
  calls: number;
  meanLatencyMs: number | null;
  recommendation: "keep" | "drop" | "insufficient-data";
}

/**
 * Offline comparison of rule-only against assisted handling, from recorded events: rule-only has no calls and no
 * proposals. With observe-only there is no executed outcome, so quality is judged by the share of decisions that
 * produced a valid proposal. A recommendation needs at least 10 decisions.
 */
export function reportBlockerDecisions(events: ReadonlyArray<{ kind: string; detail: unknown }>): DecisionReport {
  const outcomes = events.filter((e) => e.kind === OUTCOME && d(e).reason !== "dispatch-unresolved");
  const fallbacks: Record<string, number> = {};
  let proposed = 0;
  const latencies: number[] = [];
  for (const e of outcomes) {
    const detail = d(e);
    if (detail.outcome === "proposed") proposed += 1;
    else fallbacks[String(detail.reason)] = (fallbacks[String(detail.reason)] ?? 0) + 1;
    if (typeof detail.latencyMs === "number") latencies.push(detail.latencyMs);
  }
  const decisions = outcomes.filter((e) => d(e).reason !== "intervention-bound").length;
  return {
    decisions, proposed, fallbacks, calls: events.filter((e) => e.kind === REQUESTED).length,
    meanLatencyMs: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : null,
    recommendation: decisions < 10 ? "insufficient-data" : proposed / decisions >= 0.5 ? "keep" : "drop",
  };
}
