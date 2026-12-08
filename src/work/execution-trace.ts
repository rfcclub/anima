/**
 * Structured execution traces and evidence-backed failure attribution (rfcclub/anima#773).
 *
 * This is not a second telemetry system: it joins what the work loop already records (work sessions,
 * step markers and work events, stop records, cost-ledger usage) into one versioned, bounded trajectory per
 * work/session/attempt. Nothing here writes to a store, starts a provider or changes a session: a caller
 * builds a trace from facts it already has, and asks for a diagnosis only when it wants one.
 *
 * Two rules hold everywhere:
 *  - redaction is the default: secrets, credentials, absolute home paths, email addresses and remembered
 *    private text never leave the builder;
 *  - a failure is attributed to a failure class only with evidence events that are present in the trace.
 *    With no evidence the class is `unknown` and the model is not blamed.
 */

import { version as MODULE_VERSION } from "../../package.json";
import { redactSecrets } from "./publish-secrets";

/** The trace schema version. A reader refuses a trace it does not know. */
export const TRACE_VERSION = 1;

/** Storage bounds applied while the trace is built; they travel with the trace so a reader can see them. */
export interface TraceLimits {
  /** Newest events kept when a session produced more than this. */
  maxEvents: number;
  /** Longest string kept inside one event's detail. */
  maxDetailChars: number;
}

export const DEFAULT_TRACE_LIMITS: Readonly<TraceLimits> = Object.freeze({ maxEvents: 200, maxDetailChars: 2_000 });

export type TraceEventKind =
  | "session-start"
  | "provider-call"
  | "tool-call"
  | "session-stop"
  | "verifier-receipt"
  | "runtime-fault"
  | (string & {});

export type TraceOutcome = "ok" | "error" | "blocked" | "unknown" | (string & {});

/** One ordered step of a run. `seq` is the host's own event/step sequence, never renumbered. */
export interface TraceEvent {
  seq: number;
  at: string;
  kind: TraceEventKind;
  outcome: TraceOutcome;
  /** How long the action took, when the host measured it. */
  durationMs?: number;
  /** The stop reason an event records (a session-stop carries the session's own cause). */
  stopReason?: string;
  /** Redacted operational detail. */
  detail?: Record<string, unknown>;
}

/** Harness identity: which pair (issue #597) and which runtime produced this trace. */
export interface TraceHarness {
  agent: string;
  provider: string;
  model: string;
  profile: string;
  runtime: { module: string; version: string; adapter: string };
}

/** Token/time/cost usage of the attempt. Absent fields stay null: "not reported" is never a measured zero. */
export interface TraceUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Wall time of the attempt in milliseconds, when the host measured it. */
  durationMs?: number;
}

/** What the verifier (evidence collection, checks, review) returned for this attempt. */
export interface VerifierReceipt {
  kind: string;
  verified: boolean;
  head?: string;
  detail?: Record<string, unknown>;
}

export interface ExecutionTrace {
  version: number;
  workId: string;
  sessionId: string | null;
  attemptId: string;
  harness: TraceHarness;
  startedAt: string;
  endedAt: string | null;
  events: TraceEvent[];
  usage: TraceUsage | null;
  verifierReceipt: VerifierReceipt | null;
  stopReason: string;
  limits: TraceLimits;
  /** Named gaps: a missing value, a dropped duplicate or a truncation, never a guess. */
  missingData: string[];
}

/** Everything the builder needs. All of it already exists on the host side. */
export interface TraceInput {
  workId: string;
  sessionId?: string;
  attemptId: string;
  agent: string;
  provider: string;
  model: string;
  profile: string;
  runtime: { module: string; version: string; adapter: string };
  startedAt: string;
  endedAt?: string;
  events: TraceEvent[];
  usage?: TraceUsage;
  verifierReceipt?: VerifierReceipt | null;
  stopReason: string;
}

/* ------------------------------------------------------------------ */
/*  Redaction                                                          */
/* ------------------------------------------------------------------ */

/** Column names whose value is never trace content, whatever it holds. */
const SENSITIVE_KEY = /token|secret|password|passwd|authorization|credential|api[-_]?key|private[-_]?key|memory|transcript|identity/i;
/** An email address, an absolute home path: identity, not operational fact. */
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const HOME_PATH = /\/(?:Users|home)\/[^\s"'`,;)]+/g;

const REDACTED = "[redacted]";

/** Free text loses credentials, absolute home paths and email addresses; `[redacted]` marks each one. */
function redactText(text: string): string {
  return redactSecrets(text).replace(HOME_PATH, REDACTED).replace(EMAIL, REDACTED);
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") return redactRecord(value as Record<string, unknown>);
  return value;
}

function redactRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redactValue(value);
  return out;
}

/* ------------------------------------------------------------------ */
/*  Bounds                                                             */
/* ------------------------------------------------------------------ */

/** Cut every string of a detail until its serialized form fits `maxChars`, keeping the keys and the event itself. */
function boundDetail(detail: Record<string, unknown>, maxChars: number): { detail: Record<string, unknown>; truncated: boolean } {
  if (JSON.stringify(detail).length <= maxChars) return { detail, truncated: false };
  const cut = (value: unknown, limit: number): unknown => {
    if (typeof value === "string") return value.length > limit ? value.slice(0, limit) : value;
    if (Array.isArray(value)) return value.map((inner) => cut(inner, limit));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) out[key] = cut(inner, limit);
      return out;
    }
    return value;
  };
  for (let limit = maxChars; limit >= 8; limit = Math.floor(limit / 2)) {
    const bounded = cut(detail, limit) as Record<string, unknown>;
    if (JSON.stringify(bounded).length <= maxChars) return { detail: bounded, truncated: true };
  }
  // Still too large (many short keys): one marker, never an oversized row.
  return { detail: { truncated: true }, truncated: true };
}

/* ------------------------------------------------------------------ */
/*  Builder                                                            */
/* ------------------------------------------------------------------ */

/** Order by sequence (a restart may append out of order), keep the first of a duplicate, and bound the result. */
function normalizeEvents(events: TraceEvent[], limits: TraceLimits, missingData: string[]): TraceEvent[] {
  const ordered = events
    .filter((event) => Number.isFinite(event.seq))
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.seq - b.event.seq || a.index - b.index);

  const seen = new Set<number>();
  const unique: TraceEvent[] = [];
  for (const { event } of ordered) {
    if (seen.has(event.seq)) {
      missingData.push(`duplicate-event-seq:${event.seq}`);
      continue;
    }
    seen.add(event.seq);
    const base: TraceEvent = {
      seq: event.seq,
      at: event.at,
      kind: event.kind,
      outcome: event.outcome,
      ...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
      ...(event.stopReason !== undefined ? { stopReason: event.stopReason } : {}),
    };
    if (event.detail) {
      const bounded = boundDetail(redactRecord(event.detail), limits.maxDetailChars);
      if (bounded.truncated) missingData.push(`detail-truncated:${event.seq}`);
      base.detail = bounded.detail;
    }
    unique.push(base);
  }

  if (unique.length <= limits.maxEvents) return unique;
  const dropped = unique.length - limits.maxEvents;
  missingData.push(`truncated-events:${dropped}`);
  return unique.slice(-limits.maxEvents);
}

/**
 * Build one execution trace. Missing facts are recorded as null with a named gap; nothing is defaulted to a
 * plausible value, and no secret or identity text survives the redaction pass.
 */
export function buildExecutionTrace(input: TraceInput, options: { limits?: Partial<TraceLimits> } = {}): ExecutionTrace {
  const limits: TraceLimits = { ...DEFAULT_TRACE_LIMITS, ...options.limits };
  const missingData: string[] = [];

  const sessionId = input.sessionId && input.sessionId.trim() !== "" ? input.sessionId : null;
  if (sessionId === null) missingData.push("session-id");
  const endedAt = input.endedAt ?? null;
  if (endedAt === null) missingData.push("ended-at");

  const events = normalizeEvents(input.events, limits, missingData);

  const usage = input.usage
    ? { inputTokens: input.usage.inputTokens, outputTokens: input.usage.outputTokens, costUsd: input.usage.costUsd,
        ...(typeof input.usage.durationMs === "number" ? { durationMs: input.usage.durationMs } : {}) }
    : null;
  if (usage === null) missingData.push("usage");

  const receipt = input.verifierReceipt
    ? {
        kind: input.verifierReceipt.kind,
        verified: input.verifierReceipt.verified,
        ...(input.verifierReceipt.head !== undefined ? { head: input.verifierReceipt.head } : {}),
        ...(input.verifierReceipt.detail ? { detail: redactRecord(input.verifierReceipt.detail) } : {}),
      }
    : null;
  if (receipt === null) missingData.push("verifier-receipt");

  return {
    version: TRACE_VERSION,
    workId: input.workId,
    sessionId,
    attemptId: input.attemptId,
    harness: {
      agent: input.agent,
      provider: input.provider,
      model: input.model,
      profile: input.profile,
      runtime: { module: input.runtime.module, version: input.runtime.version, adapter: input.runtime.adapter },
    },
    startedAt: input.startedAt,
    endedAt,
    events,
    usage,
    verifierReceipt: receipt,
    stopReason: input.stopReason,
    limits,
    missingData,
  };
}

/* ------------------------------------------------------------------ */
/*  Bounded sink                                                       */
/* ------------------------------------------------------------------ */

export interface BoundedTraceSinkOptions {
  /** Traces kept per work; the newest are kept. */
  maxTracesPerWork?: number;
  /** Works kept; the newest are kept. */
  maxWorks?: number;
}

/**
 * A process-local, bounded holder for traces (a debugging or repair run), not the durable store. It keeps at
 * most a fixed number of attempts per work and a fixed number of works, and it can name what it holds so a
 * caller never assumes a trace it dropped is still there.
 */
export class BoundedTraceSink {
  private readonly byWork = new Map<string, Map<string, ExecutionTrace>>();
  private readonly maxTracesPerWork: number;
  private readonly maxWorks: number;

  constructor(options: BoundedTraceSinkOptions = {}) {
    this.maxTracesPerWork = Math.max(1, options.maxTracesPerWork ?? 5);
    this.maxWorks = Math.max(1, options.maxWorks ?? 100);
  }

  put(trace: ExecutionTrace): void {
    let attempts = this.byWork.get(trace.workId);
    if (!attempts) {
      attempts = new Map();
      this.byWork.set(trace.workId, attempts);
    } else {
      // Re-inserting a work moves it to the newest position.
      this.byWork.delete(trace.workId);
      this.byWork.set(trace.workId, attempts);
    }
    // A repeated attempt replaces its own trace and becomes the newest.
    attempts.delete(trace.attemptId);
    attempts.set(trace.attemptId, trace);
    while (attempts.size > this.maxTracesPerWork) {
      const oldest = attempts.keys().next();
      if (oldest.done) break;
      attempts.delete(oldest.value);
    }
    while (this.byWork.size > this.maxWorks) {
      const oldest = this.byWork.keys().next();
      if (oldest.done) break;
      this.byWork.delete(oldest.value);
    }
  }

  /** The traces held for one work, oldest first. */
  forWork(workId: string): ExecutionTrace[] {
    return [...(this.byWork.get(workId)?.values() ?? [])];
  }

  /** The works this sink holds, oldest first. */
  works(): string[] {
    return [...this.byWork.keys()];
  }
}

/* ------------------------------------------------------------------ */
/*  Failure attribution                                                */
/* ------------------------------------------------------------------ */

export type FailureClass =
  | "provider-quota"
  | "tool-policy"
  | "context-overflow"
  | "loop"
  | "premature-completion"
  | "runtime-fault"
  | "unknown";

/** One cited event: the sequence a reader can look up, and why it supports the class. */
export interface EvidenceRef {
  seq: number;
  kind: TraceEventKind;
  reason: string;
}

/** What the repair loop consumes: a proposed scope, not a verdict about the model. */
export interface RepairHypothesis {
  /** The module a change would live in (for example `src/providers`). */
  module: string;
  /** The narrower area inside it, when the class names one. */
  scope: string;
  /** A short, machine-readable statement of the proposed change. */
  change: string;
}

export interface Diagnosis {
  class: FailureClass;
  /** 0..1; a class with weak support is not reported as a certainty. */
  confidence: number;
  evidence: EvidenceRef[];
  hypothesis: RepairHypothesis | null;
  /** Always false unless a caller can prove otherwise: a failed run is not a model verdict. */
  modelBlame: boolean;
  /** Why the class is unknown, when it is. */
  unknownReason?: string;
}

const CONTEXT_OVERFLOW = /context.{0,20}(length|window)|maximum context|too many tokens|context_length_exceeded|prompt is too long/i;
const QUOTA = /quota|rate.?limit|\b429\b|insufficient|exceeded your current|credit/i;
const POLICY = /policy|sandbox|outside the allowed roots|not allowed|denied|permission|read-only/i;

function detailText(event: TraceEvent): string {
  const detail = event.detail;
  if (!detail) return "";
  const parts: string[] = [];
  for (const key of ["message", "error", "reason", "code", "fault", "tool"]) {
    const value = detail[key];
    if (typeof value === "string") parts.push(value);
  }
  return parts.join(" ");
}

function evidence(event: TraceEvent, reason: string): EvidenceRef {
  return { seq: event.seq, kind: event.kind, reason };
}

function unknown(reason: string): Diagnosis {
  return { class: "unknown", confidence: 0, evidence: [], hypothesis: null, modelBlame: false, unknownReason: reason };
}

/** The last event whose kind and outcome match. */
function lastWhere(trace: ExecutionTrace, match: (event: TraceEvent) => boolean): TraceEvent | undefined {
  return [...trace.events].reverse().find(match);
}

/**
 * Attribute a failed trace to one failure class from evidence inside it. Order matters: context overflow is
 * checked before quota (both arrive as a provider error), and a tool refusal before premature completion (a
 * blocked run may also have declared done). No evidence means `unknown`, never a guess and never model blame.
 */
export function classifyFailure(trace: ExecutionTrace): Diagnosis {
  const failures = trace.events.filter((event) => event.outcome === "error" || event.outcome === "blocked");

  // 1. The provider rejected the request for length.
  const overflow = lastWhere(trace, (event) => event.kind === "provider-call" && event.outcome === "error" && CONTEXT_OVERFLOW.test(detailText(event)));
  if (overflow) {
    return {
      class: "context-overflow", confidence: 0.9, evidence: [evidence(overflow, "provider rejected the request for its length")],
      hypothesis: { module: "src/session", scope: "compaction", change: "compact earlier or lower the assembled context budget" },
      modelBlame: false,
    };
  }

  // 2. Provider quota, rate limit or auth-class refusal.
  const quotaEvent = lastWhere(trace, (event) => event.kind === "provider-call" && event.outcome === "error" &&
    (event.detail?.code === "QUOTA_EXHAUSTED" || event.detail?.code === "RATE_LIMITED" || QUOTA.test(detailText(event))));
  if (quotaEvent || trace.stopReason === "quota") {
    // The host's own recorded stop cause is evidence too: cite the stop event when no provider event was kept.
    const cited = quotaEvent ?? lastWhere(trace, (event) => event.kind === "provider-call") ??
      lastWhere(trace, (event) => event.kind === "session-stop");
    if (cited) {
      return {
        class: "provider-quota", confidence: quotaEvent ? 0.9 : 0.6,
        evidence: [evidence(cited, quotaEvent ? "provider refused the call: quota or rate limit" : "the session recorded a quota stop")],
        hypothesis: { module: "src/providers", scope: "scheduling", change: "retry with backoff or route to another leaf provider" },
        modelBlame: false,
      };
    }
  }

  // 3. A fault in the runtime the harness runs, not in the provider answer.
  const fault = lastWhere(trace, (event) => event.kind === "runtime-fault" || (event.kind === "provider-call" && /^vm-start|worker/i.test(detailText(event))));
  if (fault || trace.stopReason === "worker_error") {
    const cited = fault ?? trace.events.at(-1);
    if (cited) {
      return {
        class: "runtime-fault",
        confidence: fault ? 0.85 : 0.6,
        evidence: [evidence(cited, fault ? "a harness/runtime fault was recorded" : "the session ended as a worker error")],
        hypothesis: { module: "src/work", scope: "runtime", change: "make the failing runtime step retryable or fail closed earlier" },
        modelBlame: false,
      };
    }
  }

  // 4. A loop: the same tool call repeated with no progress.
  const digests = new Map<string, TraceEvent[]>();
  for (const event of trace.events) {
    if (event.kind !== "tool-call") continue;
    const digest = event.detail?.argumentDigest;
    if (typeof digest !== "string") continue;
    const key = `${event.detail?.tool ?? "unknown"}:${digest}`;
    digests.set(key, [...(digests.get(key) ?? []), event]);
  }
  const repeated = [...digests.values()].sort((a, b) => b.length - a.length)[0];
  if (repeated && repeated.length >= 3 && trace.verifierReceipt === null) {
    return {
      class: "loop", confidence: 0.7,
      evidence: repeated.slice(-3).map((event) => evidence(event, "the same tool call repeated without progress")),
      hypothesis: { module: "src/work", scope: "loop-control", change: "detect the repeated call and change the prompt or stop the session" },
      modelBlame: false,
    };
  }

  // 5. A tool call the policy or the tool's own contract refused.
  const refused = lastWhere(trace, (event) => event.kind === "tool-call" && (event.outcome === "blocked" || event.outcome === "error"));
  if (refused) {
    const policy = refused.outcome === "blocked" || POLICY.test(detailText(refused));
    return {
      class: "tool-policy", confidence: policy ? 0.8 : 0.65,
      evidence: [evidence(refused, policy ? "a tool call was refused by a gate" : "a tool call failed on its own contract")],
      hypothesis: policy
        ? { module: "src/tools", scope: "policy-gate", change: "widen the declared tool contract or repair the call before it reaches the gate" }
        : { module: "src/work", scope: "tool-argument", change: "repair the rejected argument shape and retry the call once" },
      modelBlame: false,
    };
  }

  // 6. The run declared done without a verifier receipt.
  if (trace.stopReason === "done" && trace.verifierReceipt === null) {
    const stop = lastWhere(trace, (event) => event.kind === "session-stop") ?? trace.events.at(-1);
    if (stop) {
      return {
        class: "premature-completion", confidence: 0.8,
        evidence: [evidence(stop, "the run stopped as done before any verifier receipt was collected")],
        hypothesis: { module: "src/work", scope: "completion", change: "require a verified receipt before a done stop is accepted" },
        modelBlame: false,
      };
    }
  }

  if (failures.length === 0 && trace.events.length > 0) {
    return unknown("no evidence: the trace holds no failed or blocked event to attribute");
  }
  return unknown("no evidence: no class matched the recorded events");
}

/* ------------------------------------------------------------------ */
/*  Trajectory comparison                                              */
/* ------------------------------------------------------------------ */

export interface Divergence {
  seq: number;
  passing: TraceEventKind;
  failing: TraceEventKind;
}

export interface TrajectoryComparison {
  /** Both traces come from the same harness pair; a comparison across harnesses proves nothing. */
  sameHarness: boolean;
  firstDivergence: Divergence | null;
  /** Event kinds the passing run has and the failing run does not. */
  missingInFailing: TraceEventKind[];
  stopReasonChanged: { passing: string; failing: string } | null;
}

function sameHarnessIdentity(a: ExecutionTrace, b: ExecutionTrace): boolean {
  return JSON.stringify(a.harness) === JSON.stringify(b.harness);
}

/**
 * Compare a passing trajectory with a failing one from the same harness: where they first diverge, what the
 * failing run lacked, and how the stop reason changed. Different harnesses are reported, never compared.
 */
export function compareTrajectories(passing: ExecutionTrace, failing: ExecutionTrace): TrajectoryComparison {
  if (!sameHarnessIdentity(passing, failing)) {
    return { sameHarness: false, firstDivergence: null, missingInFailing: [], stopReasonChanged: null };
  }
  let firstDivergence: Divergence | null = null;
  for (let i = 0; i < Math.min(passing.events.length, failing.events.length); i++) {
    const a = passing.events[i]!;
    const b = failing.events[i]!;
    if (a.seq !== b.seq || a.kind !== b.kind || a.outcome !== b.outcome) {
      firstDivergence = { seq: a.seq, passing: a.kind, failing: b.kind };
      break;
    }
  }
  const failingKinds = new Set(failing.events.map((event) => event.kind));
  const missingInFailing = [...new Set(passing.events.map((event) => event.kind))].filter((kind) => !failingKinds.has(kind));
  return {
    sameHarness: true,
    firstDivergence,
    missingInFailing,
    stopReasonChanged: passing.stopReason === failing.stopReason
      ? null : { passing: passing.stopReason, failing: failing.stopReason },
  };
}

/* ------------------------------------------------------------------ */
/*  Collecting from the work store                                     */
/* ------------------------------------------------------------------ */

export interface CollectTraceInput {
  workId: string;
  sessionId: string;
  attemptId: string;
  /** The headless profile the session ran under (`work-engineer`, `work-revise`, ...). */
  profile: string;
  /** Overrides the runtime identity; defaults to this module's own version and the session's adapter. */
  runtime?: { module: string; version: string; adapter: string };
  limits?: Partial<TraceLimits>;
}

/**
 * Build a trace from what the work store already holds for one session: its reservation and close events,
 * its `tool-started` events, the work's recorded pull request and the session's own stop cause. Nothing new
 * is written and nothing is invented: an absent fact becomes a named gap. Returns null when the work or the
 * session is not in the store, so a caller is never handed an empty trace that looks like a real one.
 */
export function traceFromStore(store: TraceStoreReader, input: CollectTraceInput): ExecutionTrace | null {
  const work = store.getWork(input.workId);
  if (!work) return null;
  const session = store.listSessions(input.workId).find((candidate) => candidate.sessionId === input.sessionId);
  if (!session) return null;

  const events = store.listEvents(input.workId);
  const openStepIds = new Set(store.openSteps(input.workId).map((step) => step.id));
  const collected: TraceEvent[] = [];

  const detailOf = (event: { detail: unknown }) => (event.detail ?? {}) as Record<string, unknown>;

  for (const event of events) {
    const detail = detailOf(event);
    if (event.kind === "session-reserved" && detail.no === session.no) {
      collected.push({ seq: event.seq, at: event.at, kind: "session-start", outcome: "ok" });
    } else if (event.kind === "tool-started" && detail.workSessionId === session.sessionId) {
      const tool = typeof detail.tool === "string" ? detail.tool : "unknown";
      const stepId = typeof detail.stepId === "string" ? detail.stepId : "";
      collected.push({
        seq: event.seq,
        at: event.at,
        kind: "tool-call",
        // A step still open after a crash has an unknown outcome; that is not a failure and not a success.
        outcome: openStepIds.has(stepId) ? "unknown" : "ok",
        detail: {
          tool,
          ...(typeof detail.iteration === "number" ? { iteration: detail.iteration } : {}),
          ...(typeof detail.conversationSessionId === "string" ? { conversationSessionId: detail.conversationSessionId } : {}),
        },
      });
    } else if (event.kind === "session-closed" && detail.no === session.no) {
      collected.push({
        seq: event.seq, at: event.at, kind: "session-stop", outcome: "ok",
        stopReason: typeof detail.stopCause === "string" ? detail.stopCause : (session.stopCause ?? "unknown"),
      });
    }
  }

  const receipt: VerifierReceipt | null = work.prNumber !== null && work.prHead !== null
    ? { kind: "pull-request", verified: true, head: work.prHead }
    : null;

  return buildExecutionTrace({
    workId: work.workId,
    sessionId: session.sessionId,
    attemptId: input.attemptId,
    agent: work.author,
    provider: work.provider,
    model: work.model,
    profile: input.profile,
    runtime: input.runtime ?? { module: "anima", version: MODULE_VERSION, adapter: store.sessionAdapter(session.sessionId) ?? "loop" },
    startedAt: session.startedAt,
    ...(session.endedAt ? { endedAt: session.endedAt } : {}),
    events: collected,
    // The store keeps no per-session usage of its own; the cost ledger is the authority and a caller that has it
    // supplies the usage. Absent here is a named gap, never a measured zero.
    verifierReceipt: receipt,
    stopReason: session.stopCause ?? "unknown",
  }, { ...(input.limits ? { limits: input.limits } : {}) });
}

/** The part of the work store the collector reads; the real store satisfies it without a change. */
export interface TraceStoreReader {
  getWork(workId: string): { workId: string; author: string; provider: string; model: string; prNumber: number | null; prHead: string | null } | null;
  listSessions(workId: string): Array<{ sessionId: string; no: number; startedAt: string; endedAt: string | null; stopCause: string | null }>;
  listEvents(workId: string): Array<{ seq: number; at: string; kind: string; detail: unknown }>;
  openSteps(workId: string): Array<{ id: string }>;
  sessionAdapter(sessionId: string): string | null;
}
