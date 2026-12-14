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

/**
 * Storage bounds applied while the trace is built; they travel with the trace so a reader can see them. Every bound
 * is a finite positive integer after `resolveLimits`, so a caller cannot switch a bound off with `0`, `NaN` or `-1`.
 */
export interface TraceLimits {
  /** Newest events kept when a session produced more than this. */
  maxEvents: number;
  /** Longest string kept inside one event's detail. */
  maxDetailChars: number;
  /** Entries kept in `missingData`; the overflow becomes one summary entry. */
  maxMissingData: number;
  /** Longest string kept in a free-form field outside `detail` (kind, outcome, stop reason, identity). */
  maxFieldChars: number;
}

export const DEFAULT_TRACE_LIMITS: Readonly<TraceLimits> = Object.freeze({
  maxEvents: 200, maxDetailChars: 2_000, maxMissingData: 50, maxFieldChars: 200,
});

/** A finite positive integer, or the fallback: a limit a caller cannot widen by accident or by `Infinity`. */
function resolveLimit(value: number | undefined, fallback: number, minimum = 1): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return fallback;
  // A bound smaller than the smallest row the trace can write is raised, not silently violated.
  return Math.max(minimum, Math.floor(value));
}

function resolveLimits(over: Partial<TraceLimits> | undefined): TraceLimits {
  return {
    maxEvents: resolveLimit(over?.maxEvents, DEFAULT_TRACE_LIMITS.maxEvents),
    // The detail bound is the serialized size of a detail row, so it can never be smaller than the smallest row
    // (`MIN_DETAIL_CHARS`): a bound of 1 would otherwise be a bound no detail could honour.
    maxDetailChars: resolveLimit(over?.maxDetailChars, DEFAULT_TRACE_LIMITS.maxDetailChars, MIN_DETAIL_CHARS),
    maxMissingData: resolveLimit(over?.maxMissingData, DEFAULT_TRACE_LIMITS.maxMissingData),
    maxFieldChars: resolveLimit(over?.maxFieldChars, DEFAULT_TRACE_LIMITS.maxFieldChars),
  };
}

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

/**
 * What the verifier (evidence collection, checks, review) returned for this attempt. A receipt is only a receipt
 * when it names what it verified: the session/attempt it belongs to and the revision it saw. A recorded pull
 * request pointer is metadata (`ExecutionTrace.pullRequest`), never evidence that this session was verified.
 */
export interface VerifierReceipt {
  kind: string;
  verified: boolean;
  /** The session the verifier observed. Absent means the receipt does not say which run it covers. */
  sessionId?: string;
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
  /** The work's recorded pull-request pointer. Metadata: a recorded PR is not a verification of this session. */
  pullRequest: { number: number; head: string } | null;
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
  pullRequest?: { number: number; head: string } | null;
  verifierReceipt?: VerifierReceipt | null;
  stopReason: string;
}

/* ------------------------------------------------------------------ */
/*  Redaction                                                          */
/* ------------------------------------------------------------------ */

/** Column names whose value is never trace content, whatever it holds: a credential. */
const SECRET_KEY = /secret|password|passwd|authorization|credential|api[-_]?key|private[-_]?key/i;
/** Nouns that name private content (remembered text, a conversation, who the agent is) rather than an operation. */
const CONTENT_WORDS = new Set(["identity", "memory", "transcript"]);
/**
 * Heads that make a content noun an operational fact: `memoryBackend` names which store is used, `transcriptPath`
 * where it is written, `identityVersion` which revision is running. The value is metadata, not the remembered text.
 */
const OPERATIONAL_HEADS = new Set([
  "backend", "path", "version", "count", "size", "length", "limit", "enabled", "flag", "mode", "type", "adapter",
  "provider", "dir", "file", "id", "store", "table", "format", "digest", "bytes", "chars", "tokens", "ms", "at",
  "usage", "stats",
]);
/** An email address, an absolute home path: identity, not operational fact. */
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const HOME_PATH = /\/(?:Users|home)\/[^\s"'`,;)]+/g;

const REDACTED = "[redacted]";

/**
 * `token` names a credential; `inputTokens`, `tokenCount` and `max_tokens` are operational counters that a trace
 * without would explain nothing. A key is sensitive only when it names a credential, not when it counts tokens.
 */
function sensitiveKey(key: string): boolean {
  if (SECRET_KEY.test(key)) return true;
  if (namesContent(key)) return true;
  if (!/token$/i.test(key)) return false;
  return !/(?:tokens|token[-_]?count)$/i.test(key);
}

/** The words of a key, whatever its casing (`memoryBackend`, `memory_backend`, `MEMORY-BACKEND`). */
function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

/**
 * A key names private content only when a content word is not just qualified by an operational one. `memory` and
 * `agentIdentity` hold remembered text or who the agent is, so their values go; `memoryBackend` and
 * `transcriptPath` are metadata about the store, and dropping them would erase the operational facts a trace
 * exists to explain. The safe direction is content: anything not clearly operational stays redacted.
 */
function namesContent(key: string): boolean {
  const parts = words(key);
  const content = parts.filter((part) => CONTENT_WORDS.has(part));
  if (content.length === 0) return false;
  const qualifiers = parts.filter((part) => !CONTENT_WORDS.has(part));
  return qualifiers.length === 0 || !qualifiers.every((part) => OPERATIONAL_HEADS.has(part));
}

/** Free text loses credentials, absolute home paths and email addresses; `[redacted]` marks each one. */
function redactText(text: string): string {
  return redactSecrets(text).replace(HOME_PATH, REDACTED).replace(EMAIL, REDACTED);
}

/**
 * A free-form field the trace copies through (an event kind, a stop reason, a harness label). Every such field is
 * redacted and cut to the trace's string bound, so no field is a way around the redaction pass.
 */
function redactScalar(value: string, maxChars: number): string {
  const redacted = redactText(value);
  return redacted.length > maxChars ? redacted.slice(0, maxChars) : redacted;
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") return redactRecord(value as Record<string, unknown>);
  return value;
}

function redactRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const safeKey = redactText(key);
    out[safeKey] = sensitiveKey(key) ? REDACTED : redactValue(value);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  Bounds                                                             */
/* ------------------------------------------------------------------ */

/** The row that replaces a detail too large to cut down; it is the last candidate, never an over-limit fallback. */
const TRUNCATION_MARKER: Readonly<Record<string, unknown>> = Object.freeze({ truncated: true });

/** The smallest honoured detail bound: the serialized size of the marker row a truncated detail becomes. */
const MIN_DETAIL_CHARS = JSON.stringify(TRUNCATION_MARKER).length;

/**
 * Cut every string of a detail until its serialized form fits `maxChars`, keeping the keys and the event itself.
 * `maxChars` is at least `MIN_DETAIL_CHARS` (see `resolveLimits`), so the marker row always fits: a bound the trace
 * reports is a bound the trace honours, never a fallback row that is larger than the limit.
 */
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
  // Still too large (many short keys): one marker row, which the resolved bound always has room for.
  return { detail: { ...TRUNCATION_MARKER }, truncated: true };
}

/* ------------------------------------------------------------------ */
/*  Builder                                                            */
/* ------------------------------------------------------------------ */

/**
 * Named gaps, bounded: a long history can produce one diagnostic per dropped duplicate or truncated detail, so the
 * list itself is capped and the overflow becomes a single summary entry. Every entry is a fixed-shape marker
 * (`name` or `name:value`) whose value is a number, never free text, so a diagnostic cannot carry private data.
 */
class Diagnostics {
  private readonly kept: string[] = [];
  private dropped = 0;
  constructor(private readonly max: number) {}

  add(entry: string): void {
    if (this.kept.length < this.max) this.kept.push(entry);
    else this.dropped += 1;
  }

  /** The kept markers, plus one summary of the dropped ones; never longer than the limit. */
  toArray(): string[] {
    if (this.dropped === 0) return [...this.kept];
    // A limit of one leaves no room for a kept marker and a summary: the summary alone names the whole overflow.
    if (this.max < 2) return [`omitted-diagnostics:${this.dropped + this.kept.length}`];
    return [...this.kept.slice(0, this.max - 1), `omitted-diagnostics:${this.dropped}`];
  }
}

/** Order by sequence (a restart may append out of order), keep the first of a duplicate, and bound the result. */
function normalizeEvents(events: TraceEvent[], limits: TraceLimits, diagnostics: Diagnostics): TraceEvent[] {
  const ordered = events
    .filter((event) => Number.isFinite(event.seq))
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.seq - b.event.seq || a.index - b.index);
  if (ordered.length < events.length) diagnostics.add(`dropped-non-finite-seq:${events.length - ordered.length}`);

  const seen = new Set<number>();
  const unique: TraceEvent[] = [];
  for (const { event } of ordered) {
    if (seen.has(event.seq)) {
      diagnostics.add(`duplicate-event-seq:${event.seq}`);
      continue;
    }
    seen.add(event.seq);
    const field = (value: string) => redactScalar(value, limits.maxFieldChars);
    const base: TraceEvent = {
      seq: event.seq,
      at: field(event.at),
      kind: field(event.kind),
      outcome: field(event.outcome),
      ...(typeof event.durationMs === "number" && Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}),
      ...(event.stopReason !== undefined ? { stopReason: field(event.stopReason) } : {}),
    };
    if (event.detail) {
      const bounded = boundDetail(redactRecord(event.detail), limits.maxDetailChars);
      if (bounded.truncated) diagnostics.add(`detail-truncated:${event.seq}`);
      base.detail = bounded.detail;
    }
    unique.push(base);
  }

  if (unique.length <= limits.maxEvents) return unique;
  const dropped = unique.length - limits.maxEvents;
  diagnostics.add(`truncated-events:${dropped}`);
  return unique.slice(-limits.maxEvents);
}

/**
 * Build one execution trace. Missing facts are recorded as null with a named gap; nothing is defaulted to a
 * plausible value, and no secret or identity text survives the redaction pass.
 */
export function buildExecutionTrace(input: TraceInput, options: { limits?: Partial<TraceLimits> } = {}): ExecutionTrace {
  const limits = resolveLimits(options.limits);
  const diagnostics = new Diagnostics(limits.maxMissingData);

  // Both identifying timestamps normalize the same way: a blank string is absent, never a recorded value.
  const present = (value: string | undefined): string | null => (value !== undefined && value.trim() !== "" ? value : null);
  const sessionId = present(input.sessionId);
  if (sessionId === null) diagnostics.add("session-id");
  const endedAt = present(input.endedAt);
  if (endedAt === null) diagnostics.add("ended-at");

  const events = normalizeEvents(input.events, limits, diagnostics);

  const usage = input.usage
    ? { inputTokens: input.usage.inputTokens, outputTokens: input.usage.outputTokens, costUsd: input.usage.costUsd,
        ...(typeof input.usage.durationMs === "number" ? { durationMs: input.usage.durationMs } : {}) }
    : null;
  if (usage === null) diagnostics.add("usage");

  const boundedReceiptDetail = input.verifierReceipt?.detail
    ? boundDetail(redactRecord(input.verifierReceipt.detail), limits.maxDetailChars).detail
    : null;
  const receipt = input.verifierReceipt
    ? {
        kind: redactScalar(input.verifierReceipt.kind, limits.maxFieldChars),
        // A receipt that does not name the session it verified is not a receipt for this one.
        verified: input.verifierReceipt.verified === true && input.verifierReceipt.sessionId !== undefined &&
          sessionId !== null && input.verifierReceipt.sessionId === sessionId,
        ...(input.verifierReceipt.sessionId !== undefined
          ? { sessionId: redactScalar(input.verifierReceipt.sessionId, limits.maxFieldChars) } : {}),
        ...(input.verifierReceipt.head !== undefined ? { head: redactScalar(input.verifierReceipt.head, limits.maxFieldChars) } : {}),
        ...(boundedReceiptDetail
          ? { detail: boundedReceiptDetail }
          : {}),
      }
    : null;
  if (receipt === null) diagnostics.add("verifier-receipt");

  const pullRequest = input.pullRequest ?? null;
  if (pullRequest === null) diagnostics.add("pull-request");

  // Every free-form string that leaves the builder goes through the same redaction and length bound as an event.
  const field = (value: string) => redactScalar(value, limits.maxFieldChars);

  return {
    version: TRACE_VERSION,
    workId: field(input.workId),
    sessionId: sessionId === null ? null : field(sessionId),
    attemptId: field(input.attemptId),
    harness: {
      agent: field(input.agent),
      provider: field(input.provider),
      model: field(input.model),
      profile: field(input.profile),
      runtime: {
        module: field(input.runtime.module),
        version: field(input.runtime.version),
        adapter: field(input.runtime.adapter),
      },
    },
    startedAt: field(input.startedAt),
    endedAt: endedAt === null ? null : field(endedAt),
    events,
    usage,
    pullRequest: pullRequest
      ? { number: pullRequest.number, head: field(pullRequest.head) }
      : null,
    verifierReceipt: receipt,
    stopReason: field(input.stopReason),
    limits,
    missingData: diagnostics.toArray(),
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

/** The sink bounds used when a caller passes none, or passes one that is not a finite positive integer. */
const DEFAULT_SINK_LIMITS: Readonly<Required<BoundedTraceSinkOptions>> = Object.freeze({ maxTracesPerWork: 5, maxWorks: 100 });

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
    // Resolved like a trace bound: `NaN`, `Infinity`, `0` or a fraction cannot switch eviction off.
    this.maxTracesPerWork = resolveLimit(options.maxTracesPerWork, DEFAULT_SINK_LIMITS.maxTracesPerWork);
    this.maxWorks = resolveLimit(options.maxWorks, DEFAULT_SINK_LIMITS.maxWorks);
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
/** A runtime fault named at the start of a provider message: `vm-start|worker` anchored, never "worker" anywhere. */
const RUNTIME_FAULT = /^(?:vm-start|worker)/i;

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

/**
 * The receipt only counts when it is verified. A receipt that does not name the session it observed is stored with
 * `verified: false`, which is the builder's way of saying "not a receipt for this one" — so it is treated as absent,
 * never as evidence that the run was checked.
 */
function verifiedReceipt(trace: ExecutionTrace): VerifierReceipt | null {
  return trace.verifierReceipt?.verified === true ? trace.verifierReceipt : null;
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
    // The host's own recorded stop cause is evidence too, and it is the only honest citation then: a successful
    // provider call earlier in the session is not evidence of a quota refusal, so cite the stop event instead.
    const cited = quotaEvent ?? lastWhere(trace, (event) => event.kind === "session-stop");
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
  const fault = lastWhere(trace, (event) => event.kind === "runtime-fault" ||
    (event.kind === "provider-call" && event.outcome === "error" && RUNTIME_FAULT.test(detailText(event))));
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
  if (repeated && repeated.length >= 3 && verifiedReceipt(trace) === null) {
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
  if (trace.stopReason === "done" && verifiedReceipt(trace) === null) {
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
  /** The kind the passing run had at that sequence, or null when the passing run stopped earlier. */
  passing: TraceEventKind | null;
  /** The kind the failing run had at that sequence, or null when the failing run stopped earlier. */
  failing: TraceEventKind | null;
}

export interface TrajectoryComparison {
  /** Both traces come from the same harness pair; a comparison across harnesses proves nothing. */
  sameHarness: boolean;
  firstDivergence: Divergence | null;
  /** Event kinds the passing run has and the failing run does not. */
  missingInFailing: TraceEventKind[];
  stopReasonChanged: { passing: string; failing: string } | null;
}

/**
 * Compare the harness by field, not by `JSON.stringify`: property insertion order is not part of the identity, and a
 * serializer that happened to reorder keys would make two traces of one harness look different.
 */
function sameHarnessIdentity(a: ExecutionTrace, b: ExecutionTrace): boolean {
  const left = a.harness;
  const right = b.harness;
  return left.agent === right.agent &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.profile === right.profile &&
    left.runtime.module === right.runtime.module &&
    left.runtime.version === right.runtime.version &&
    left.runtime.adapter === right.runtime.adapter;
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
  // Compare the whole of both runs, not only the shared prefix: a run that kept acting after the other stopped has
  // diverged at that step, and a length-capped loop would silently ignore it.
  for (let i = 0; i < Math.max(passing.events.length, failing.events.length); i++) {
    const a = passing.events[i];
    const b = failing.events[i];
    if (!a || !b) {
      // One run ended here: the step the other one took is the divergence, and the absent side is null.
      const present = (a ?? b)!;
      firstDivergence = { seq: present.seq, passing: a ? a.kind : null, failing: b ? b.kind : null };
      break;
    }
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
  const notes: string[] = [];
  // Steps this collector could not tie to the requested session, and tool actions with no recorded result. Both are
  // counted and named below rather than dropped, because a filtered-out action is a silent hole in the trace.
  let unattributedSteps = 0;
  let otherSessionSteps = 0;
  let unknownToolOutcomes = 0;

  const detailOf = (event: { detail: unknown }) => (event.detail ?? {}) as Record<string, unknown>;

  for (const event of events) {
    const detail = detailOf(event);
    if (event.kind === "session-reserved" && detail.no === session.no) {
      collected.push({ seq: event.seq, at: event.at, kind: "session-start", outcome: "ok" });
    } else if (event.kind === "tool-started") {
      const workSessionId = typeof detail.workSessionId === "string" ? detail.workSessionId : null;
      if (workSessionId !== session.sessionId) {
        // A step that names no work-session (a caller that did not pass one) is unattributed; a step that names
        // another session belongs to it. Either way it is not this trace's action, and dropping it silently would
        // leave the trace looking complete while a concurrent session's actions are missing from it.
        if (workSessionId === null) unattributedSteps += 1;
        else otherSessionSteps += 1;
        continue;
      }
      const tool = typeof detail.tool === "string" ? detail.tool : "unknown";
      const stepId = typeof detail.stepId === "string" ? detail.stepId : "";
      // The store records that a step was begun and how its marker ended, never the tool's own result. A closed
      // step says the lifecycle finished, not that the action succeeded, so the outcome stays unknown.
      const state = openStepIds.has(stepId) ? "open" : stepId === "" ? "unrecorded" : "closed";
      unknownToolOutcomes += 1;
      collected.push({
        seq: event.seq,
        at: event.at,
        kind: "tool-call",
        outcome: "unknown",
        detail: {
          tool,
          ...(typeof detail.iteration === "number" ? { iteration: detail.iteration } : {}),
          stepState: state,
          // No result was recorded for this action, so nothing in the trace can say it succeeded.
          resultRecorded: false,
        },
      });
    } else if (event.kind === "session-closed" && detail.no === session.no) {
      collected.push({
        seq: event.seq, at: event.at, kind: "session-stop", outcome: "ok",
        stopReason: typeof detail.stopCause === "string" ? detail.stopCause : (session.stopCause ?? "unknown"),
      });
    }
  }

  if (unattributedSteps > 0) notes.push(`unattributed-steps:${unattributedSteps}`);
  if (otherSessionSteps > 0) notes.push(`steps-other-session:${otherSessionSteps}`);
  if (unknownToolOutcomes > 0) notes.push(`tool-outcomes-unknown:${unknownToolOutcomes}`);

  // The recorded pull request is a pointer, not a verification of this session: it carries no session or revision
  // observation. It travels as metadata and the receipt stays absent (a named gap) until an observation names both.
  const pullRequest = work.prNumber !== null && work.prHead !== null
    ? { number: work.prNumber, head: work.prHead }
    : null;

  const trace = buildExecutionTrace({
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
    pullRequest,
    verifierReceipt: null,
    stopReason: session.stopCause ?? "unknown",
  }, { ...(input.limits ? { limits: input.limits } : {}) });

  // The collector's own gaps join the builder's, still under the same bound.
  if (notes.length > 0) {
    const bounded = new Diagnostics(trace.limits.maxMissingData);
    for (const entry of [...trace.missingData, ...notes]) bounded.add(entry);
    trace.missingData = bounded.toArray();
  }
  return trace;
}

/** The part of the work store the collector reads; the real store satisfies it without a change. */
export interface TraceStoreReader {
  getWork(workId: string): { workId: string; author: string; provider: string; model: string; prNumber: number | null; prHead: string | null } | null;
  listSessions(workId: string): Array<{ sessionId: string; no: number; startedAt: string; endedAt: string | null; stopCause: string | null }>;
  listEvents(workId: string): Array<{ seq: number; at: string; kind: string; detail: unknown }>;
  openSteps(workId: string): Array<{ id: string }>;
  sessionAdapter(sessionId: string): string | null;
}
