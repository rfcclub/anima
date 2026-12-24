/**
 * Durable work store for the castle work loop (anima #135).
 *
 * One row per work, one row per execution session, an append-only event log.
 * The caps live here and survive restart and reclaim: a session is reserved (and
 * counted) before it starts, and a session found open after a crash is charged its
 * whole deadline, so a restart can never give a work more time than it had.
 *
 * Only the work's own state is kept. Mesh claim/report state stays in Mesh.
 */

import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { hasLegacyAllowance, loadWorkConfig, parseStoredCaps, profileFor, type BudgetConfig, type WorkCaps, type WorkConfig } from "./config";
import { isCleanStopStatus } from "./generated-excludes";
import { laneOf, type LaneKind } from "./lane";
import { HANDOFF_MAX_CHARS } from "./work-order";
import type { QuarantinedFile } from "./quarantine";
import { rereviewNoticeKey } from "./rereview";
import { verifiedMeshSender } from "../mesh-a2a/inbox-envelope";
import type { A2AInboxRequest } from "../continuity/mesh-ingress";
import { BudgetDecisionRejected, parseBudgetDecision, type BudgetDecisionPolicy } from "./budget-mesh";
import { ensureWorkOrdersSchema } from "./order-queue";
import type { ReviewClaimCounts, ReviewClaimReservation } from "../mesh-jobs/review-limits";

export type WorkState = "queued" | "running" | "checkpointed" | "in-review" | "revising" | "accepted" | "blocked";

export interface WorkRecord {
  workId: string;
  repo: string;
  issue: number;
  /** Which lane kind carries the work (anima #741); a record without a value is an `anima` work. */
  lane: LaneKind;
  approvedDigest: string;
  author: string;
  provider: string;
  model: string;
  /** The provider profile the work is pinned to (issue #740); null for a work created before profiles existed. */
  profile: string | null;
  /** Optional stronger exploration model pinned for prewalk (#276). */
  walkerProvider?: string;
  walkerModel?: string;
  state: WorkState;
  generation: number;
  branch: string;
  root: string;
  caps: WorkCaps;
  sessionsUsed: number;
  iterationsUsed: number;
  execMsUsed: number;
  blockedReason: string | null;
  /** The pull request this work opened, recorded once the host has verified it. */
  prNumber: number | null;
  prHead: string | null;
  prUrl: string | null;
  /** The Mesh start-work job, for the enqueuer's confirmation after acceptance. */
  startJobId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutboxEntry {
  key: string;
  workId: string;
  purpose: "review" | "revise" | "confirm" | "contact" | "owner-notice";
  payload: unknown;
  /**
   * `superseded` is an operation that was never sent and never will be: the head it named moved on, so the pull
   * request's new head owns the work instead (rfcclub/anima#646). It is not `done`, so a later slide cannot read it
   * as an enqueue that happened.
   */
  status: "pending" | "done" | "superseded";
  attempts: number;
  retryAt: number;
  lastError: string | null;
}

export interface SessionRecord {
  sessionId: string;
  workId: string;
  no: number;
  jobId: string;
  claimId: string;
  generation: number;
  deadlineMs: number;
  /** The profile the session actually ran on; the counter of running sessions per profile is derived from it. */
  profile: string | null;
  /** The provider plan the session ran on; the counter of running sessions per provider is derived from it. */
  provider: string | null;
  /** Extra time past the deadline for the handoff task (0 when the adapter has none). */
  graceMs: number;
  /** Execution time held from the agent's budget when this session was admitted. */
  heldMs: number;
  startedAt: string;
  endedAt: string | null;
  stopCause: string | null;
  iterations: number;
  execMs: number;
  endedUnknown: boolean;
  /** A provided session's last checkpoint note (anima #741); null for an in-process session. */
  handoffNote: string | null;
  /** `start-work` for the first pass, `revise` when a review asked for changes (rfcclub/anima#715). */
  kind: "start-work" | "revise";
}

/** What the host knows about a session's end (rfcclub/anima#238 AC-8): each tree field is a value or a marker. */
export interface StopRecord {
  sessionId: string;
  workId: string;
  adapter: string;
  stopCause: string;
  cessation: "proven" | "unproven";
  /** The check that failed when cessation is unproven. */
  cessationCheck: string | null;
  head: string;
  status: string;
  evidence: string;
  /** A trusted checkpoint (AC-9). */
  trusted: boolean;
  /** Written by recovery after a host crash, not observed. */
  interrupted: boolean;
  recordedAt: string;
}

/** One checkpoint of a provided session (anima #741): the pushed head and the note that came with it. */
export interface WorkCheckpoint {
  workId: string;
  sessionId: string;
  seq: number;
  head: string;
  note: string;
  at: string;
}

/**
 * One local telemetry record per ended session (rfcclub/anima#715). Counts and enumerated facts only: no prompt
 * text, model output, file contents or secrets. A field the host could not observe is null, never a guess.
 */
export interface SessionTelemetry {
  sessionId: string;
  workId: string;
  no: number;
  author: string;
  adapter: string;
  model: string;
  kind: "start-work" | "revise";
  at: string;
  /** From the session's start to its recorded end. */
  wallMs: number;
  /** Summed provider latency of the calls linked to this session. */
  modelMs: number | null;
  modelCalls: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  iterations: number;
  stopCause: string;
  /** Commits on the work branch from the recorded base to the session's head. */
  commits: number | null;
  /** Number of paths in that range; names are never stored. */
  filesChanged: number | null;
  /** Not measured (#817): always null; null means "not measured", never zero. */
  testsRun: number | null;
  /** Not measured (#817): always null; null means "not measured", never zero. */
  testsPassed: number | null;
  openedPr: boolean;
  updatedPr: boolean;
}

/** One local record per ended work (rfcclub/anima#715): accepted, blocked or closed, with its totals. */
export interface WorkOutcomeTelemetry {
  workId: string;
  author: string;
  state: "accepted" | "blocked" | "closed";
  reason: string | null;
  at: string;
  sessions: number;
  wallMs: number;
  costUsd: number | null;
  approvalToPrMs: number | null;
  approvalToMergeMs: number | null;
  reviewRounds: number;
}

export interface WorkEvent {
  seq: number;
  workId: string;
  at: string;
  kind: string;
  detail: unknown;
}

export type ProgressClassification = "first" | "unchanged" | "changed" | "unknown" | "stale" | "duplicate_worker";
export interface ProgressObservation {
  workId: string;
  sessionId: string;
  claimId: string;
  generation: number;
  signal: AbortSignal;
  callHash: string;
  resultHash: string | null;
  stateHash: string | null;
}

export type StepKind = "provider" | "compaction" | "tool";
export type StepOutcome = "in-progress" | "completed" | "unknown" | "verified";

export interface StepRecord {
  id: string;
  workId: string;
  sessionId: string;
  seq: number;
  kind: StepKind;
  outcome: StepOutcome;
}

export type DomainItemStatus = "not_started" | "in_progress" | "completed" | "failed";
export type DomainJson = null | boolean | number | string | DomainJson[] | { [key: string]: DomainJson };
export type DomainEvidence = { type: "note" | "reference"; value: string };
export type DomainResult =
  | { type: "text"; value: string }
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "json"; value: DomainJson };

/** The signal must be the host-owned signal for this session, not one supplied by a worker. */
export interface DomainProgressOwner {
  workId: string;
  sessionId: string;
  leaseId: string;
  generation: number;
  signal: AbortSignal;
}

export interface DomainProgressItem {
  workId: string;
  id: string;
  owner: { sessionId: string; leaseId: string; generation: number };
  status: DomainItemStatus;
  evidence: DomainEvidence[];
  result: DomainResult | null;
  revision: number;
}

export interface DomainProgressUpdate {
  /** The revision read before this update; an immediate identical retry is idempotent. */
  expectedRevision: number;
  status: DomainItemStatus;
  evidence: DomainEvidence[];
  result: DomainResult | null;
}

export interface CreateWorkInput {
  repo: string;
  issue: number;
  /** Content digest of the approved issue (hex), carried in the job's work reference. */
  approvedDigest: string;
  config: WorkConfig;
  /** The profile named by the approved issue's label; absent means the configured default profile. */
  profile?: string | null;
  /** The id from the job's work reference; generated when absent. */
  workId?: string;
  /** A final block known before the row exists (a deleted issue): the row is inserted blocked, never visible as queued. */
  blockedReason?: string;
  /** Which lane kind carries the work; omitted is `anima`, as for every record that predates the lane. */
  lane?: LaneKind;
}

export interface CreateWorkResult {
  created: boolean;
  work: WorkRecord;
  /** Set when a work for this issue is active under a different approved digest. */
  refused?: "approval changed";
}

export type ReserveResult =
  | { ok: true; session: SessionRecord; maxIterations: number; deadlineMs: number }
  | { ok: false; reason: "no-work" | "state" | "stalled" | "budget" | "profile" | "provider" | "sessions" };

export type BudgetRequestStatus = "pending" | "granted" | "refused";

/**
 * Who granted a request, by kind (rfcclub/anima#776): the automatic rule, an orchestrating agent (bounded by
 * `orchestratorGrantMax`), or a person (unbounded). The requesting agent is never any of them.
 */
export type GrantRole = "auto" | "orchestrator" | "owner";

/** Evidence an agent files with a budget request (rfcclub/anima#776): what is done, what is left, the head it stopped on. */
export interface BudgetEvidence {
  done: string | null;
  left: string | null;
  /** The pull request head (or the commit) the agent stopped on; a new head since the last grant is progress. */
  head: string | null;
  /**
   * How much effort the work is expected to need, when it carries an estimate. It is shown to the person deciding the
   * request and is never the amount asked for, never a limit and never a ground for refusing a session (#776).
   */
  estimateMs?: number | null;
}

export interface BudgetRequest {
  requestId: string;
  workId: string;
  agent: string;
  requestedMs: number;
  evidence: BudgetEvidence;
  status: BudgetRequestStatus;
  /** True once the automatic rule declined: a person must decide. */
  needsPerson: boolean;
  /** Who granted it ("auto", an orchestrating agent, the owner); null while pending or refused. */
  grantedBy: string | null;
  filedAt: string;
  decidedAt: string | null;
}

export interface AgentBudget {
  agent: string;
  grantedMs: number;
  spentMs: number;
  /** Execution time held by sessions that are still open; it is neither spent nor available. */
  heldMs: number;
  /** What the agent may still be granted: granted minus spent minus held. */
  remainingMs: number;
  /**
   * True when spending itself has used the whole grant. Only this is exhaustion; a zero `remainingMs` caused by an
   * open session's hold is contention for balance the agent still has (rfcclub/anima#776 review).
   */
  exhausted: boolean;
}

export interface StoreOptions {
  /** Base of the per-work roots; defaults to `ANIMA_WORK_ROOT` or `~/.anima/work`. */
  rootBase?: string;
  now?: () => number;
  /**
   * Reads one session's cost from the cost ledger, by `(workId, sessionNo)`. It is the fallback for a session whose
   * telemetry record is missing or carries no cost, so a failed telemetry write cannot shrink a work's outcome.
   * Absent, an unrecorded session contributes no cost, exactly as an unobserved fact.
   */
  readSessionCost?: (workId: string, sessionNo: number) => { costUsd: number | null } | null;
  /**
   * Where a telemetry write failure is reported. Telemetry never fails a transition or a session, so a write that
   * does not land would otherwise be invisible: the caller's result is unchanged and only this log records the loss.
   */
  log?: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
  /**
   * The deployment's budget rules (rfcclub/anima#776): the grant a new agent starts with, the automatic ceiling and
   * its limits. Absent, an agent starts with the approved defaults.
   */
  budget?: Partial<BudgetConfig>;
  budgetDecisionPolicy?: BudgetDecisionPolicy;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DIGEST = /^[0-9a-f]{12,64}$/i;
const WORK_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const SECRET_KEY = /token|secret|password|authorization|capability|transcript|credential|api[-_]?key/i;
const DOMAIN_ITEM_ID = /^[^\u0000-\u001f\u007f]{1,128}$/u;

/** `ANIMA_WORK_DB` wins; under `NODE_ENV=test` the default is memory, never the live file. */
export function resolveWorkDbPath(env: Record<string, string | undefined> = process.env): string {
  if (env.ANIMA_WORK_DB) return env.ANIMA_WORK_DB;
  if (env.NODE_ENV === "test") return ":memory:";
  return join(env.HOME ?? homedir(), ".anima", "work.db");
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v);
    return out;
  }
  return value;
}

/**
 * Whether a store call lost the write lock to another connection within `busy_timeout` (rfcclub/anima#823 review).
 * SQLite reports `SQLITE_BUSY` for a lock it could not take; that is a reason to offer the work again, never a fault
 * of the call itself, so the caller can hand the claim back instead of failing it.
 */
function isSqliteBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^SQLITE_BUSY(?:_|$)/.test(code);
}

const id = (prefix: string) => prefix + randomBytes(5).toString("hex");
/** Generates an opaque non-credential correlation ID reusing the store's ID helper. */
export const createWorkOpaqueId = (prefix: string): string => id(prefix);

type Row = Record<string, unknown>;

function canonicalDomainJson(value: unknown, ancestors = new Set<object>(), depth = 0): DomainJson {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || depth >= 50 || ancestors.has(value)) throw new TypeError("invalid domain JSON value");
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) throw new TypeError("invalid domain JSON object");
  if (Object.getOwnPropertySymbols(value).length) throw new TypeError("invalid domain JSON object");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.keys(value).length !== value.length) throw new TypeError("invalid domain JSON array");
      return Array.from({ length: value.length }, (_, i) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
        if (!descriptor || !("value" in descriptor)) throw new TypeError("invalid domain JSON array");
        return canonicalDomainJson(descriptor.value, ancestors, depth + 1);
      });
    }
    const result: Record<string, DomainJson> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor)) throw new TypeError("invalid domain JSON property");
      result[key] = canonicalDomainJson(descriptor.value, ancestors, depth + 1);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function domainPair(value: unknown): value is { type: unknown; value: unknown } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === 2 && keys.includes("type") && keys.includes("value") &&
    ["type", "value"].every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor !== undefined && "value" in descriptor && descriptor.enumerable;
    });
}

function validateDomainUpdate(input: DomainProgressUpdate): { status: DomainItemStatus; evidence: string; result: string | null } {
  if (!input || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new TypeError("invalid domain item revision");
  }
  if (!input || !["not_started", "in_progress", "completed", "failed"].includes(input.status)) {
    throw new TypeError("invalid domain item status");
  }
  if (!Array.isArray(input.evidence) || input.evidence.length > 65_536 ||
      Reflect.ownKeys(input.evidence).length !== input.evidence.length + 1) {
    throw new TypeError("invalid domain evidence");
  }
  const entries = Array.from({ length: input.evidence.length }, (_, index) => {
    const property = Object.getOwnPropertyDescriptor(input.evidence, String(index));
    const entry: unknown = property && "value" in property && property.enumerable ? property.value : null;
    if (!domainPair(entry) || (entry.type !== "note" && entry.type !== "reference") || typeof entry.value !== "string") {
      throw new TypeError("invalid domain evidence");
    }
    return { type: entry.type, value: entry.value };
  });
  const evidence = JSON.stringify(entries);
  let result: string | null = null;
  if (input.result !== null) {
    const value: unknown = input.result;
    if (!domainPair(value)) throw new TypeError("invalid domain result");
    if (value.type === "text" && typeof value.value === "string") result = JSON.stringify({ type: value.type, value: value.value });
    else if (value.type === "number" && typeof value.value === "number" && Number.isFinite(value.value)) result = JSON.stringify({ type: value.type, value: value.value });
    else if (value.type === "boolean" && typeof value.value === "boolean") result = JSON.stringify({ type: value.type, value: value.value });
    else if (value.type === "json") result = JSON.stringify({ type: value.type, value: canonicalDomainJson(value.value) });
    else throw new TypeError("invalid domain result");
  }
  if (input.status === "completed" && result === null) throw new TypeError("completed domain item requires a result");
  if (Buffer.byteLength(evidence) + Buffer.byteLength(result ?? "") > 65_536) throw new RangeError("domain item data is too large");
  return { status: input.status, evidence, result };
}

function toDomainItem(r: Row): DomainProgressItem {
  return {
    workId: r.work_id as string,
    id: r.item_id as string,
    owner: { sessionId: r.session_id as string, leaseId: r.lease_id as string, generation: r.generation as number },
    status: r.status as DomainItemStatus,
    evidence: JSON.parse(r.evidence_json as string) as DomainEvidence[],
    result: r.result_json === null ? null : JSON.parse(r.result_json as string) as DomainResult,
    revision: r.revision as number,
  };
}

function toWork(r: Row): WorkRecord {
  return {
    workId: r.work_id as string,
    repo: r.repo as string,
    issue: r.issue as number,
    lane: laneOf(r.lane),
    approvedDigest: r.approved_digest as string,
    author: r.author as string,
    provider: r.provider as string,
    model: r.model as string,
    profile: (r.profile as string | null) ?? null,
    ...(r.walker_provider && r.walker_model
      ? { walkerProvider: r.walker_provider as string, walkerModel: r.walker_model as string }
      : {}),
    state: r.state as WorkState,
    generation: r.generation as number,
    branch: r.branch as string,
    root: r.root as string,
    caps: parseStoredCaps(r.caps_json as string),
    sessionsUsed: r.sessions_used as number,
    iterationsUsed: r.iterations_used as number,
    execMsUsed: r.exec_ms_used as number,
    blockedReason: (r.blocked_reason as string | null) ?? null,
    prNumber: (r.pr_number as number | null) ?? null,
    prHead: (r.pr_head as string | null) ?? null,
    prUrl: (r.pr_url as string | null) ?? null,
    startJobId: (r.start_job_id as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toAgentBudget(r: Row): AgentBudget {
  const grantedMs = r.granted_ms as number;
  const spentMs = r.spent_ms as number;
  const heldMs = (r.held_ms as number | null) ?? 0;
  return {
    agent: r.agent as string, grantedMs, spentMs, heldMs,
    remainingMs: Math.max(0, grantedMs - spentMs - heldMs),
    // Exhaustion is about spending alone. A hold that makes `remainingMs` zero is temporary contention: the balance
    // is still the agent's and returns when the open session closes (rfcclub/anima#776 review).
    exhausted: spentMs >= grantedMs,
  };
}

function toSession(r: Row): SessionRecord {
  return {
    sessionId: r.session_id as string,
    workId: r.work_id as string,
    no: r.no as number,
    jobId: r.job_id as string,
    claimId: r.claim_id as string,
    generation: r.generation as number,
    deadlineMs: r.deadline_ms as number,
    profile: (r.profile as string | null) ?? null,
    provider: (r.provider as string | null) ?? null,
    graceMs: (r.grace_ms as number | null) ?? 0,
    heldMs: (r.held_ms as number | null) ?? 0,
    startedAt: r.started_at as string,
    endedAt: (r.ended_at as string | null) ?? null,
    stopCause: (r.stop_cause as string | null) ?? null,
    iterations: r.iterations as number,
    execMs: r.exec_ms as number,
    endedUnknown: (r.ended_unknown as number) === 1,
    handoffNote: (r.handoff_note as string | null) ?? null,
    kind: (r.kind as string | null) === "revise" ? "revise" : "start-work",
  };
}

function toCheckpoint(r: Row): WorkCheckpoint {
  return {
    workId: r.work_id as string,
    sessionId: r.session_id as string,
    seq: r.seq as number,
    head: r.head as string,
    note: r.note as string,
    at: r.at as string,
  };
}

/**
 * A session's wall time from the session ledger alone: its start to its recorded end, or its charged execution time
 * when it never recorded an end. It is the same quantity the telemetry recorder stores, so an outcome sums the same
 * wall time whether or not a session's telemetry write landed.
 */
function sessionWallMs(session: SessionRecord): number {
  if (!session.endedAt) return Math.max(0, session.execMs);
  const ms = Date.parse(session.endedAt) - Date.parse(session.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : Math.max(0, session.execMs);
}

function toStop(r: Row): StopRecord {
  return {
    sessionId: r.session_id as string,
    workId: r.work_id as string,
    adapter: r.adapter as string,
    stopCause: r.stop_cause as string,
    cessation: r.cessation as StopRecord["cessation"],
    cessationCheck: (r.cessation_check as string | null) ?? null,
    head: r.head as string,
    status: r.status as string,
    evidence: r.evidence as string,
    trusted: (r.trusted as number) === 1,
    interrupted: (r.interrupted as number) === 1,
    recordedAt: r.recorded_at as string,
  };
}

/** One lane-level event (rfcclub/anima#801): `idle` while no work holds a slot and no approved issue waits. */
export interface LaneEvent {
  seq: number;
  at: string;
  kind: string;
  detail: unknown;
}

export type RereviewNoticeKind = "review" | "offer" | "owner";

export interface PrReviewerRecord {
  meshId: string;
  replaced: boolean;
  coveredHead: string | null;
  offeredHead: string | null;
  /** True while their change request on this pull request is unanswered by an approval, even if GitHub dismissed it. */
  heldCr: boolean;
  /** The head they were last asked about. */
  askedHead: string | null;
  /** When they were last seen busy elsewhere, which restarts the handover clock. */
  waitingSince: number | null;
}

export interface RereviewJobRecord {
  jobId: string;
  repo: string;
  number: number;
  head: string;
  /** When the review job was handed to the mesh. */
  enqueuedAt: number;
  /** When one other reviewer was offered it; null until then. */
  offeredAt: number | null;
  /** Nobody was left to offer it to; the owner deadline still runs. */
  noAlternate: boolean;
  /** The mesh ID of the work's author, so the author is never offered the job. */
  authorMeshId: string | null;
  /** The GitHub actor of the work's author, same reason. */
  authorLogin: string | null;
}

function toOutbox(r: Row): OutboxEntry {
  return {
    key: r.key as string, workId: r.work_id as string, purpose: r.purpose as OutboxEntry["purpose"],
    payload: JSON.parse(r.payload_json as string), status: r.status as OutboxEntry["status"],
    attempts: r.attempts as number, retryAt: r.retry_at as number, lastError: (r.last_error as string | null) ?? null,
  };
}

/**
 * The fixed set of reason codes a blocked or closed outcome may carry. Each pattern matches only the lane's own
 * leading wording; the stored value is the code, never the caller's text, so raw error text, model output and
 * identifiers cannot reach a telemetry record (rfcclub/anima#715).
 */
const OUTCOME_REASON_CODES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^approval changed\b/, "approval changed"],
  [/^session executor failed\b/, "session executor failed"],
  [/^no verified pull request\b/, "no verified pull request"],
  [/^publish fallback produced no verified pull request\b/, "publish fallback produced no verified pull request"],
  [/^pull request (#\d+ )?closed without merge\b/, "pull request closed without merge"],
  [/^dirty tree at done\b/, "dirty tree at done"],
  [/^limit checkpoint refused\b/, "limit checkpoint refused"],
  [/^limit checkpoint adoption unrecorded\b/, "limit checkpoint adoption unrecorded"],
  [/^revise job stalled\b/, "revise job stalled"],
  [/^revision job .* ended without a session\b/, "revision job ended without a session"],
  [/^external adapter is disabled\b/, "external adapter is disabled"],
  [/^continuation check unavailable\b/, "continuation check unavailable"],
  [/^stop record could not be written\b/, "stop record could not be written"],
  [/^pinned model unavailable\b/, "pinned model unavailable"],
  [/^worker tools returned empty results\b/, "worker tools returned empty results"],
  [/^worker reported blocked\b/, "worker reported blocked"],
  [/^sessions exhausted\b/, "sessions exhausted"],
];

/** A safe reason code for a blocked or closed outcome: a member of the fixed set above, or null. */
export function boundedReason(reason: string | null): string | null {
  if (!reason) return null;
  const text = reason.trim().toLowerCase();
  for (const [pattern, code] of OUTCOME_REASON_CODES) if (pattern.test(text)) return code;
  return null;
}

/** A nullable numeric column, read as a number or as absent. Nothing else is coerced to a number. */
function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function toSessionTelemetry(r: Row): SessionTelemetry {
  const num = numOrNull;
  return {
    sessionId: r.session_id as string,
    workId: r.work_id as string,
    no: r.no as number,
    author: r.author as string,
    adapter: r.adapter as string,
    model: r.model as string,
    kind: r.kind as SessionTelemetry["kind"],
    at: r.at as string,
    wallMs: r.wall_ms as number,
    modelMs: num(r.model_ms),
    modelCalls: num(r.model_calls),
    inputTokens: num(r.input_tokens),
    outputTokens: num(r.output_tokens),
    cacheReadTokens: num(r.cache_read_tokens),
    cacheWriteTokens: num(r.cache_write_tokens),
    costUsd: num(r.cost_usd),
    iterations: r.iterations as number,
    stopCause: r.stop_cause as string,
    commits: num(r.commits),
    filesChanged: num(r.files_changed),
    testsRun: num(r.tests_run),
    testsPassed: num(r.tests_passed),
    openedPr: (r.opened_pr as number) === 1,
    updatedPr: (r.updated_pr as number) === 1,
  };
}

function toOutcomeTelemetry(r: Row): WorkOutcomeTelemetry {
  const num = numOrNull;
  return {
    workId: r.work_id as string,
    author: r.author as string,
    state: r.state as WorkOutcomeTelemetry["state"],
    reason: (r.reason as string | null) ?? null,
    at: r.at as string,
    sessions: r.sessions as number,
    wallMs: r.wall_ms as number,
    costUsd: num(r.cost_usd),
    approvalToPrMs: num(r.approval_to_pr_ms),
    approvalToMergeMs: num(r.approval_to_merge_ms),
    reviewRounds: r.review_rounds as number,
  };
}

const RESERVABLE: ReadonlySet<WorkState> = new Set(["queued", "checkpointed", "revising"]);

/** The tool names the store accepts from a provider: anything else is recorded as `unknown`. */
const KNOWN_TOOLS: ReadonlySet<string> = new Set(["bash", "read", "write", "edit", "publish", "record_plan", "exec"]);

/**
 * How long an *unposted* review-claim row may stay untouched before it can no longer describe a live claim
 * (rfcclub/anima#823 review). A claim that was posted (`done`) is never pruned by age: it stops counting only when its
 * pull request is known to be closed or merged, so a long review of a pull request that is still open can never hand
 * its slot to somebody else. A lease the worker lost is dropped by the claim path itself; this bound only clears a
 * `claimed` row a crash left behind.
 */
const REVIEW_CLAIM_LEASE_MS = 24 * 3_600_000;

/**
 * A block written when a work reached a lane limit; only such a block may be continued.
 *
 * The first two forms are the per-work allowance that older records carry (rfcclub/anima#776). No work is blocked with
 * them any more, but they stay readable so an existing record is still re-armed. The third form is what the lane
 * writes now: the agent's budget was spent and the checkpoint could not be continued yet, with what was used.
 */
export const LIMIT_BLOCK_REASON =
  /^(?:execution time limit reached|sessions exhausted \(\d+ of \d+ used\)|agent budget spent after \d+ sessions? and \d+ s; limit checkpoint needs reconciliation)(?:; publish fallback declined: .*)?$/;

/**
 * The two forms only an older deployment's per-work allowance wrote (rfcclub/anima#776). They stay readable so an
 * existing block can be re-armed once behind the recovery checks; the block may name a session count that ran out
 * when a session was *reserved*, so the stop that follows it need not be a limit stop.
 */
export const LEGACY_ALLOWANCE_BLOCK_REASON =
  /^(?:execution time limit reached|sessions exhausted \(\d+ of \d+ used\))(?:; publish fallback declined: .*)?$/;

/** A block written when consecutive revise rounds ended without a new pull request head (rfcclub/anima#712). */
export const NO_PROGRESS_BLOCK_REASON = /^no progress in \d+ revise rounds$/;

/** The block a stored retry event answers, or null when it carries none (rfcclub/anima#801). */
export function retryBlockOf(detail: unknown): number | null {
  const block = (detail as { block?: unknown } | null)?.block;
  return typeof block === "number" && Number.isSafeInteger(block) ? block : null;
}

/**
 * Whether a stored work is approved for the digest being dispatched. The dispatch digest is the 12 hex `issueDigest`;
 * a stored digest may be longer or differ in case, so its 12-char prefix, compared without regard to case, is the one
 * comparison every reader shares: the store, the lane read and the dispatcher (rfcclub/anima#801 review).
 */
export function sameApprovalDigest(stored: string, digest: string): boolean {
  return stored.toLowerCase().slice(0, 12) === digest.toLowerCase().slice(0, 12);
}

function sameApproval(work: WorkRecord, digest: string): boolean {
  return sameApprovalDigest(work.approvedDigest, digest);
}

/**
 * The block the reconciler writes when the revision it queued for a head can no longer run (rfcclub/anima#646).
 * A new head on the pull request is exactly what answers it: the revision it named is history, and the new head
 * deserves its own review instead of the work waiting for a person.
 */
export const REVISION_UNRUNNABLE_BLOCK_REASON = "revision job cannot run; recovery required";

/** Block reason written when a revising work has no job progress within reviseStallMs (rfcclub/anima#781). */
export const REVISE_STALLED_REASON = "revise job stalled";
/** Default stall bound (2 hours) before a revising work without job progress is parked (rfcclub/anima#781). */
export const DEFAULT_REVISE_STALL_MS = 7_200_000;
const REVISE_PROGRESS_EVENTS: ReadonlySet<string> = new Set([
  "revise-dispatched", "session-reserved", "session-closed", "pull-request",
  "lookup-retry", "lookup-recovered", "revise-round-counted",
]);

/** Latest revision dispatch anchor and progress timestamp for a work (rfcclub/anima#781). */
export function latestReviseProgressMs(
  events: readonly WorkEvent[],
  head?: string | null,
): { anchorAt: number; lastProgressAt: number; jobId: string | null } | null {
  const normHead = head ? head.toLowerCase() : null;
  const matchesHead = (event: WorkEvent): boolean => {
    if (!normHead) return true;
    const h = (event.detail as { head?: unknown } | null)?.head;
    return typeof h === "string" && h.toLowerCase() === normHead;
  };
  const anchor = events.filter((e) => e.kind === "revise-dispatched" && matchesHead(e)).at(-1)
    ?? events.filter((e) => e.kind === "changes-requested" && matchesHead(e)).at(-1);
  if (!anchor) return null;
  const anchorAt = Date.parse(anchor.at) || 0;
  let lastProgressAt = anchorAt;
  for (const event of events) {
    if (event.seq <= anchor.seq || !REVISE_PROGRESS_EVENTS.has(event.kind)) continue;
    const at = Date.parse(event.at) || 0;
    if (at > lastProgressAt) lastProgressAt = at;
  }
  const rawJob = anchor.kind === "revise-dispatched" ? (anchor.detail as { jobId?: unknown } | null)?.jobId : null;
  return { anchorAt, lastProgressAt, jobId: typeof rawJob === "string" && rawJob ? rawJob : null };
}

/** Records the no-progress block with the reason the reconciler recognizes (rfcclub/anima#712). */
export function noProgressReason(maxStalledRounds: number): string {
  return `no progress in ${maxStalledRounds} revise rounds`;
}

export class WorkStore {
  private readonly now: () => number;
  private readonly rootBase: string;
  private readonly readSessionCost: ((workId: string, sessionNo: number) => { costUsd: number | null } | null) | null;
  private readonly log: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
  private readonly budgetDecisionPolicy?: BudgetDecisionPolicy;
  /** The deployment's grant and automatic-rule bounds; never attached to a work (rfcclub/anima#776). */
  readonly budget: BudgetConfig;
  private readonly domainSessions = new WeakMap<AbortSignal, string>();
  private readonly revokedDomainSessions = new Set<string>();

  private constructor(private readonly db: Database, options: StoreOptions) {
    this.now = options.now ?? Date.now;
    this.rootBase = options.rootBase ?? process.env.ANIMA_WORK_ROOT ?? join(homedir(), ".anima", "work");
    this.readSessionCost = options.readSessionCost ?? null;
    this.log = options.log ?? (() => {});
    this.budgetDecisionPolicy = options.budgetDecisionPolicy;
    this.budget = loadWorkConfig({ budget: options.budget ?? {} }).budget;
    this.migrate();
  }

  static open(path: string = resolveWorkDbPath(), options: StoreOptions = {}): WorkStore {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path);
    db.run("PRAGMA busy_timeout = 500");
    // The telemetry tables and the work log declare their parents by `REFERENCES`; enforce them so a record can
    // never point at a session or work that does not exist (rfcclub/anima#715).
    db.run("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") db.run("PRAGMA journal_mode = WAL");
    return new WorkStore(db, options);
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS works (
        work_id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        issue INTEGER NOT NULL,
        approved_digest TEXT NOT NULL,
        author TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        state TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0,
        branch TEXT NOT NULL,
        root TEXT NOT NULL,
        caps_json TEXT NOT NULL,
        sessions_used INTEGER NOT NULL DEFAULT 0,
        iterations_used INTEGER NOT NULL DEFAULT 0,
        exec_ms_used INTEGER NOT NULL DEFAULT 0,
        blocked_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    // One active work per repository, issue and approved revision; an accepted work frees the slot.
    this.db.run(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_works_active ON works(repo, issue, approved_digest) WHERE state != 'accepted'",
    );
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_sessions (
        session_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        no INTEGER NOT NULL,
        job_id TEXT NOT NULL,
        claim_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        deadline_ms INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        stop_cause TEXT,
        iterations INTEGER NOT NULL DEFAULT 0,
        exec_ms INTEGER NOT NULL DEFAULT 0,
        ended_unknown INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'start-work',
        UNIQUE (work_id, no)
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        detail_json TEXT NOT NULL
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_work_events_work ON work_events(work_id, seq)");
    // Columns added after the first schema: nullable, added on open when missing.
    const workColumns = (this.db.query("PRAGMA table_info(works)").all() as Array<{ name: string }>).map((c) => c.name);
    for (const column of ["pr_number INTEGER", "pr_head TEXT", "pr_url TEXT", "start_job_id TEXT", "profile TEXT", "walker_provider TEXT", "walker_model TEXT", "lane TEXT"]) {
      if (!workColumns.includes(column.split(" ")[0]!)) this.db.run(`ALTER TABLE works ADD COLUMN ${column}`);
    }
    // Operations that reach outside (enqueue a review, enqueue a revise, confirm a job). The key makes each one
    // idempotent: the same work, pull request and head never queue the same operation twice.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_outbox (
        key TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        purpose TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        done_at TEXT
      )
    `);
    // A marker written before each provider call and closed after it. One still open after a restart is a
    // step whose effects are unknown and must be checked before anything is repeated.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_steps (
        step_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        outcome TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_work_steps_work ON work_steps(work_id, outcome, started_at)");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_progress_observations (
        work_id TEXT NOT NULL REFERENCES works(work_id),
        call_hash TEXT NOT NULL,
        result_hash TEXT,
        state_hash TEXT,
        streak INTEGER NOT NULL,
        PRIMARY KEY (work_id, call_hash)
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_domain_items (
        work_id TEXT NOT NULL REFERENCES works(work_id),
        item_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES work_sessions(session_id),
        lease_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('not_started', 'in_progress', 'completed', 'failed')),
        evidence_json TEXT NOT NULL,
        result_json TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (work_id, item_id)
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_domain_revoked_leases (
        session_id TEXT PRIMARY KEY REFERENCES work_sessions(session_id),
        lease_id TEXT NOT NULL,
        generation INTEGER NOT NULL
      )
    `);
    // One stop record per session end (rfcclub/anima#238 AC-8): each tree field a value or unknown/unavailable/untrusted.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_stops (
        session_id TEXT PRIMARY KEY REFERENCES work_sessions(session_id),
        work_id TEXT NOT NULL REFERENCES works(work_id),
        adapter TEXT NOT NULL,
        stop_cause TEXT NOT NULL,
        cessation TEXT NOT NULL,
        cessation_check TEXT,
        head TEXT NOT NULL,
        status TEXT NOT NULL,
        evidence TEXT NOT NULL,
        trusted INTEGER NOT NULL DEFAULT 0,
        interrupted INTEGER NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL
      )
    `);
    // Telemetry (rfcclub/anima#715): one local record per ended session and one per ended work. Additive, numeric and
    // enumerated only — never prompt text, model output, file contents or secrets. A write failure never fails a session.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_session_telemetry (
        session_id TEXT PRIMARY KEY REFERENCES work_sessions(session_id),
        work_id TEXT NOT NULL REFERENCES works(work_id),
        no INTEGER NOT NULL,
        author TEXT NOT NULL,
        adapter TEXT NOT NULL,
        model TEXT NOT NULL,
        kind TEXT NOT NULL,
        at TEXT NOT NULL,
        wall_ms INTEGER NOT NULL,
        model_ms INTEGER,
        model_calls INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        cost_usd REAL,
        iterations INTEGER NOT NULL,
        stop_cause TEXT NOT NULL,
        commits INTEGER,
        files_changed INTEGER,
        tests_run INTEGER,
        tests_passed INTEGER,
        opened_pr INTEGER NOT NULL DEFAULT 0,
        updated_pr INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_session_telemetry_work ON work_session_telemetry(work_id, at)");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_outcomes (
        work_id TEXT PRIMARY KEY REFERENCES works(work_id),
        author TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT,
        at TEXT NOT NULL,
        sessions INTEGER NOT NULL,
        wall_ms INTEGER NOT NULL,
        cost_usd REAL,
        approval_to_pr_ms INTEGER,
        approval_to_merge_ms INTEGER,
        review_rounds INTEGER NOT NULL
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_work_outcomes_at ON work_outcomes(at)");
    // Re-review notices (rfcclub/anima#730). One row per notice and head: the primary key makes a second observation
    // of the same head a no-op, so a restart never notifies twice. It is keyed by repository and number rather than a
    // work, because pull requests outside the work lane are notified too.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS rereview_notices (
        notice_key TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        head TEXT NOT NULL,
        login TEXT NOT NULL,
        kind TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        delivered_at INTEGER
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_rereview_notices_head ON rereview_notices(repo, number, head)");
    // Who a pull request outside the work loop was given to: they stay with it across heads.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS pr_reviewers (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        mesh_id TEXT NOT NULL,
        assigned_at INTEGER NOT NULL,
        replaced INTEGER NOT NULL DEFAULT 0,
        covered_head TEXT,
        offered_head TEXT,
        PRIMARY KEY (repo, number, mesh_id)
      )
    `);
    const reviewerColumns = (this.db.query("PRAGMA table_info(pr_reviewers)").all() as Array<{ name: string }>).map((c) => c.name);
    for (const column of ["held_cr INTEGER NOT NULL DEFAULT 0", "asked_head TEXT", "waiting_since INTEGER"]) {
      if (!reviewerColumns.includes(column.split(" ")[0]!)) this.db.run(`ALTER TABLE pr_reviewers ADD COLUMN ${column}`);
    }
    this.db.run("CREATE TABLE IF NOT EXISTS pr_review_queue (mesh_id TEXT PRIMARY KEY, position INTEGER NOT NULL)");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS pr_review_heads (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        head TEXT NOT NULL,
        first_asked_at INTEGER NOT NULL,
        PRIMARY KEY (repo, number, head)
      )
    `);
    // A notice is recorded before it is sent (`delivered_at` null) and marked delivered only once the mesh took it,
    // so a send that failed is retried on a later tick instead of being lost (rfcclub/anima#730).
    const noticeColumns = (this.db.query("PRAGMA table_info(rereview_notices)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!noticeColumns.includes("delivered_at")) {
      this.db.run("ALTER TABLE rereview_notices ADD COLUMN delivered_at INTEGER");
      // Rows written before this column existed were recorded at the moment they were sent.
      this.db.run("UPDATE rereview_notices SET delivered_at = sent_at");
    }
    // Lane-level events (rfcclub/anima#801): the lane records that it was idle so the next poll stays quiet.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS lane_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        detail_json TEXT NOT NULL
      )
    `);
    // One row per review job that was handed to the mesh, so a later tick can tell whether a reviewer claimed it.
    // `offered_at` is the moment one other reviewer was offered it (null until then); `no_alternate` says the pool
    // had nobody left to offer it to, which keeps the owner deadline running.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS rereview_jobs (
        job_id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        head TEXT NOT NULL,
        enqueued_at INTEGER NOT NULL,
        offered_at INTEGER,
        no_alternate INTEGER NOT NULL DEFAULT 0,
        author_mesh_id TEXT,
        author_login TEXT,
        finished INTEGER NOT NULL DEFAULT 0
      )
    `);
    const jobColumns = (this.db.query("PRAGMA table_info(rereview_jobs)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!jobColumns.includes("no_alternate")) this.db.run("ALTER TABLE rereview_jobs ADD COLUMN no_alternate INTEGER NOT NULL DEFAULT 0");
    if (!jobColumns.includes("author_mesh_id")) this.db.run("ALTER TABLE rereview_jobs ADD COLUMN author_mesh_id TEXT");
    if (!jobColumns.includes("author_login")) this.db.run("ALTER TABLE rereview_jobs ADD COLUMN author_login TEXT");
    // Review load (rfcclub/anima#823): one row per review one pool reviewer holds on a pull request, so the claim
    // path can count a reviewer's open pull requests and the reviewers on one head from data the store already keeps,
    // without a GitHub call. A row is written when the review job is claimed, kept after the review is posted (the
    // reviewer holds that pull request until it closes or merges) and removed when the claim ends without a review.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS review_claims (
        claim_id TEXT PRIMARY KEY,
        reviewer_mesh_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        head TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT,
        lease_expires_at INTEGER
      )
    `);
    const claimColumns = (this.db.query("PRAGMA table_info(review_claims)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!claimColumns.includes("lease_expires_at")) this.db.run("ALTER TABLE review_claims ADD COLUMN lease_expires_at INTEGER");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_review_claims_reviewer ON review_claims(reviewer_mesh_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_review_claims_pr ON review_claims(repo, number, head)");
    // Where the bounded per-claim state read of an assignee-mode poll stopped (rfcclub/anima#1029): the next poll
    // starts after the last number read and wraps, so every claim is read on some poll instead of the same first
    // few being read on every poll.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS review_claim_read_cursors (
        repo TEXT PRIMARY KEY,
        last_number INTEGER NOT NULL
      )
    `);
    // The claim numbers whose state read failed on the latest assignee-mode poll of each repository
    // (rfcclub/anima#1029 review): the next poll reads them first, so a transient read failure costs one poll instead
    // of a whole cycle of the bounded window. Rewritten per poll, so a claim read successfully is forgotten.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS review_claim_read_failures (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        PRIMARY KEY (repo, number)
      )
    `);
    // Budget is granted to an agent, not to a work (rfcclub/anima#776).
    this.db.run(`
      CREATE TABLE IF NOT EXISTS agent_budgets (
        agent TEXT PRIMARY KEY,
        granted_ms INTEGER NOT NULL,
        spent_ms INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )
    `);
    // One row per request an agent files when its budget is spent and its work is unfinished.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS budget_requests (
        request_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        agent TEXT NOT NULL,
        requested_ms INTEGER NOT NULL,
        evidence_json TEXT NOT NULL,
        status TEXT NOT NULL,
        needs_person INTEGER NOT NULL DEFAULT 0,
        granted_by TEXT,
        filed_at TEXT NOT NULL,
        decided_at TEXT,
        notified_at TEXT,
        granted_role TEXT
      )
    `);
    // A record written before the notice column existed has never told anyone, so a person is told once, now.
    const requestColumns = (this.db.query("PRAGMA table_info(budget_requests)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!requestColumns.includes("notified_at")) this.db.run("ALTER TABLE budget_requests ADD COLUMN notified_at TEXT");
    // Who granted, by role: an orchestrating agent's grants are bounded, a person's are not (rfcclub/anima#776).
    if (!requestColumns.includes("granted_role")) this.db.run("ALTER TABLE budget_requests ADD COLUMN granted_role TEXT");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_budget_requests_agent ON budget_requests(agent, status)");
    // One work never has two open requests, and that is a property of the store, not of its callers (#776 review): an
    // existing record is never rewritten or dropped, so this index is created only where the stored rows allow it. A
    // record that already holds two pending rows for a work keeps them readable; the filing paths return the oldest
    // (`openBudgetRequest`) and never add another.
    try {
      this.db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_requests_one_open ON budget_requests(work_id) WHERE status = 'pending'");
    } catch {
      // An older record already holds more than one open request for a work; nothing is rewritten to satisfy the index.
    }
    // A stored record written before #776 still carries a per-work allowance. It is dropped here, once, so no
    // record keeps an allowance it never had; the rest of the record is unchanged.
    for (const row of this.db.query("SELECT work_id, caps_json FROM works").all() as Array<{ work_id: string; caps_json: string }>) {
      if (!hasLegacyAllowance(row.caps_json)) continue;
      this.db.run("UPDATE works SET caps_json = ? WHERE work_id = ?", [JSON.stringify(parseStoredCaps(row.caps_json)), row.work_id]);
    }
    const sessionColumns = (this.db.query("PRAGMA table_info(work_sessions)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!sessionColumns.includes("adapter")) this.db.run("ALTER TABLE work_sessions ADD COLUMN adapter TEXT");
    // Extra time past the deadline the executor may use for the handoff task; charged in full if the host crashes.
    if (!sessionColumns.includes("grace_ms")) this.db.run("ALTER TABLE work_sessions ADD COLUMN grace_ms INTEGER NOT NULL DEFAULT 0");
    // The profile a session ran on (issue #740); read back to count the running sessions of a profile.
    if (!sessionColumns.includes("profile")) this.db.run("ALTER TABLE work_sessions ADD COLUMN profile TEXT");
    // The provider plan a session ran on (issue #740): two profiles on one plan share its concurrency pool.
    if (!sessionColumns.includes("provider")) this.db.run("ALTER TABLE work_sessions ADD COLUMN provider TEXT");
    // Sessions open before this migration carry NULL profile/provider; take them from their work so the caps count them.
    this.db.run(
      "UPDATE work_sessions SET profile = COALESCE(profile, (SELECT w.profile FROM works w WHERE w.work_id = work_sessions.work_id)), provider = COALESCE(provider, (SELECT w.provider FROM works w WHERE w.work_id = work_sessions.work_id)) WHERE ended_at IS NULL AND (profile IS NULL OR provider IS NULL)",
    );
    // A provided session's own handoff note (anima #741); in-process sessions keep theirs in the work tree.
    if (!sessionColumns.includes("handoff_note")) this.db.run("ALTER TABLE work_sessions ADD COLUMN handoff_note TEXT");
    // Checkpoints of a provided session (anima #741): each pushed head with the note that came with it.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_checkpoints (
        work_id TEXT NOT NULL REFERENCES works(work_id),
        session_id TEXT NOT NULL REFERENCES work_sessions(session_id),
        seq INTEGER NOT NULL,
        head TEXT NOT NULL,
        note TEXT NOT NULL,
        at TEXT NOT NULL,
        PRIMARY KEY (work_id, session_id, seq)
      )
    `);
    // What the session was for: its kind must survive a restart, so recovery records it as what it was (#715).
    if (!sessionColumns.includes("kind")) this.db.run("ALTER TABLE work_sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'start-work'");
    // The budget this session holds from the agent's balance while it runs (rfcclub/anima#776 review). An open
    // session's hold is what a second work of the same agent cannot reserve against.
    if (!sessionColumns.includes("held_ms")) this.db.run("ALTER TABLE work_sessions ADD COLUMN held_ms INTEGER NOT NULL DEFAULT 0");
    const budgetColumns = (this.db.query("PRAGMA table_info(agent_budgets)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!budgetColumns.includes("held_ms")) this.db.run("ALTER TABLE agent_budgets ADD COLUMN held_ms INTEGER NOT NULL DEFAULT 0");
    // Decisions are ordered by when they were made, not by when the request was filed (rfcclub/anima#776 review):
    // a request resolved later gets a larger sequence, so a reordered resolution never slips past a grant limit.
    if (!requestColumns.includes("decided_seq")) this.db.run("ALTER TABLE budget_requests ADD COLUMN decided_seq INTEGER");
    if (!requestColumns.includes("evaluated_at")) this.db.run("ALTER TABLE budget_requests ADD COLUMN evaluated_at TEXT");
    // A record written before the decision order existed carries decisions (a grant, a refusal) without one. Every
    // decided row is given its place in the order once, in the order the decisions were made (`decided_at`, with the
    // stored row order as a stable tie-breaker), because a grant made before this column existed must still bound the
    // progress a later request shows (#776 review): with a NULL sequence `latestGrantSeq()` reads 0, the agent looks
    // never granted, and a session that ended *before* that grant would count as progress under it.
    const unordered = this.db.query(
      "SELECT COUNT(*) AS n FROM budget_requests WHERE status IN ('granted', 'refused') AND decided_seq IS NULL",
    ).get() as { n: number };
    if ((unordered.n ?? 0) > 0) {
      this.db.transaction(() => {
        const decided = this.db.query(
          `SELECT rowid FROM budget_requests WHERE status IN ('granted', 'refused')
           ORDER BY COALESCE(decided_at, ''), rowid`,
        ).all() as Array<{ rowid: number }>;
        decided.forEach((row, i) => this.db.run("UPDATE budget_requests SET decided_seq = ? WHERE rowid = ?", [i + 1, row.rowid]));
      })();
    }
    ensureWorkOrdersSchema(this.db);
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  // ---- works -------------------------------------------------------------------

  createWork(input: CreateWorkInput): CreateWorkResult {
    if (!REPO.test(input.repo)) throw new RangeError(`invalid repository ${input.repo}`);
    if (!Number.isInteger(input.issue) || input.issue <= 0) throw new RangeError(`invalid issue number ${input.issue}`);
    if (!DIGEST.test(input.approvedDigest)) throw new RangeError("approved digest must be 12 to 64 hex characters");
    if (input.workId !== undefined && !WORK_ID.test(input.workId)) throw new RangeError(`invalid work id ${input.workId}`);

    return this.db.transaction((): CreateWorkResult => {
      // An open work (queued, running, checkpointed, in review, revising) decides first: the same digest is the same
      // work, another digest blocks it and is refused so a second writer never starts.
      const open = this.db
        .query("SELECT * FROM works WHERE repo = ? AND issue = ? AND state NOT IN ('accepted', 'blocked') ORDER BY created_at DESC LIMIT 1")
        .get(input.repo, input.issue) as Row | null;
      if (open) {
        if ((open.approved_digest as string).toLowerCase() === input.approvedDigest.toLowerCase()) {
          return { created: false, work: toWork(open) };
        }
        // A second revision must never start a second writer: block the one that exists.
        this.blockIfOpen(open.work_id as string, "approval changed");
        return { created: false, work: this.mustGet(open.work_id as string), refused: "approval changed" };
      }
      // A blocked work is final for its own digest (an edited issue is the only way to ask for a new attempt), but it
      // must never stop a new work for a new digest of the same issue.
      const blockedSame = this.db
        .query("SELECT * FROM works WHERE repo = ? AND issue = ? AND state = 'blocked' AND approved_digest = ? ORDER BY created_at DESC LIMIT 1")
        .get(input.repo, input.issue, input.approvedDigest.toLowerCase()) as Row | null;
      if (blockedSame) return { created: false, work: toWork(blockedSame) };

      const workId = input.workId ?? id("w");
      if (this.db.query("SELECT 1 FROM works WHERE work_id = ?").get(workId)) {
        throw new RangeError(`work id ${workId} already exists`);
      }
      // The profile decides the pinned pair and the caps (issue #740). An unknown label is refused here, before a row
      // exists, so a mistaken label can never quietly fall back to the default.
      // A work created already blocked for an unknown label keeps the requested name unresolved: it records the
      // label instead of pinning the default pair, and writes no profile-pinned event, so it can never read as
      // having been pinned to the default.
      let profile: ReturnType<typeof profileFor>;
      let unresolvedLabel: string | null = null;
      try {
        profile = profileFor(input.config, input.profile ?? null);
      } catch (error) {
        if (!input.blockedReason || input.profile == null || !(error instanceof RangeError) || !/^unknown work profile /.test(error.message)) throw error;
        profile = profileFor(input.config, null);
        unresolvedLabel = input.profile;
      }
      const at = this.stamp();
      this.db.run(
        `INSERT INTO works (work_id, repo, issue, approved_digest, author, provider, model, profile, walker_provider, walker_model, state, blocked_reason, branch, root, caps_json, lane, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          workId, input.repo, input.issue, input.approvedDigest.toLowerCase(),
          // The stored profile name is NULL unless a profiles map is configured: `profileFor` calls the host-wide pair
          // "default", but that placeholder is not a configured profile name and is never stored. A legacy work is
          // therefore resolved through `profileFor(config, null)`, exactly like a work pinned to the default profile.
          input.config.author, profile.provider, profile.model, unresolvedLabel ?? (input.config.profiles ? profile.name : null),
          input.config.walker?.provider ?? null, input.config.walker?.model ?? null,
          input.blockedReason ? "blocked" : "queued", input.blockedReason ?? null,
          `work/${input.issue}-${workId}`, join(this.rootBase, input.repo, workId),
          JSON.stringify(profile.caps), laneOf(input.lane), at, at,
        ],
      );
      this.writeEvent(workId, "created", { repo: input.repo, issue: input.issue, author: input.config.author, lane: laneOf(input.lane) });
      if (input.config.profiles && unresolvedLabel === null) {
        this.writeEvent(workId, "profile-pinned", { profile: profile.name, provider: profile.provider, model: profile.model,
          ...(input.profile ? { source: "issue-label" } : { source: "default" }) });
      }
      return { created: true, work: this.mustGet(workId) };
    })();
  }

  getWork(workId: string): WorkRecord | null {
    const r = this.db.query("SELECT * FROM works WHERE work_id = ?").get(workId) as Row | null;
    return r ? toWork(r) : null;
  }

  private mustGet(workId: string): WorkRecord {
    const w = this.getWork(workId);
    if (!w) throw new Error(`work ${workId} not found`);
    return w;
  }

  listWorks(): WorkRecord[] {
    return (this.db.query("SELECT * FROM works ORDER BY created_at, work_id").all() as Row[]).map(toWork);
  }

  setState(workId: string, state: WorkState, blockedReason?: string): void {
    const reason = state === "blocked" ? (blockedReason ?? "blocked") : null;
    const at = this.stamp();
    this.db.run("UPDATE works SET state = ?, blocked_reason = ?, updated_at = ? WHERE work_id = ?", [state, reason, at, workId]);
    this.writeEvent(workId, "state", { state, reason });
    // Telemetry (rfcclub/anima#715) rides along the one transition choke point. It is additive and never affects the
    // transition: a failure is logged and the caller's result is unchanged, and a later transition replaces the row.
    try {
      this.recordOutcomeIfTerminal(workId, state, reason, at);
    } catch (error) {
      this.logTelemetryFailure("work outcome telemetry could not be written", workId, error);
    }
  }

  /**
   * The outcome of a work that has ended, or nothing while it runs. A terminal state writes the current row; a
   * transition back to a nonterminal state (a recovery) removes an earlier terminal row, so a work that runs again
   * is never reported as ended. Only `running`/`checkpointed`/`in-review`/`revising`/`queued` clear it: an accepted
   * work has ended for good and keeps its record.
   *
   * `closed` is not a work state, so it never arrives here: the closed outcome is written by `recordClosedOutcome`
   * when the reconciler sees the pull request closed without merge, keeping the work's own `blocked` state.
   */
  private recordOutcomeIfTerminal(workId: string, state: WorkState, reason: string | null, at?: string): void {
    if (state !== "accepted" && state !== "blocked") {
      this.clearOutcome(workId);
      return;
    }
    if (!this.recordEndedOutcome(workId, state, reason, at)) {
      this.logTelemetryFailure("work outcome telemetry could not be written", workId, null);
    }
  }

  /**
   * Removes the outcome row of a work that is running again. A stale `blocked` snapshot and a `closed` row
   * (its pull request closed without merge) are both cleared by a recovery; an `accepted` row is never touched. Never throws.
   */
  private clearOutcome(workId: string): void {
    try {
      this.db.run("DELETE FROM work_outcomes WHERE work_id = ? AND state IN ('blocked', 'closed')", [workId]);
    } catch (error) {
      this.logTelemetryFailure("work outcome telemetry could not be cleared", workId, error);
    }
  }

  /** Reports a telemetry write that did not land. Never throws: a log is all a failed record can leave behind. */
  private logTelemetryFailure(message: string, workId: string, error: unknown): void {
    try {
      this.log("error", message, {
        workId, ...(error === null ? {} : { error: error instanceof Error ? error.message : String(error) }),
      });
    } catch {
      /* a logger that throws must not fail the transition either */
    }
  }

  /**
   * Writes the outcome of a work the lane has finished with, marked closed rather than recoverable. Nothing else
   * happens: the work's own state is left as the caller set it, so scheduling and recovery keep their rules.
   * Returns false when there is no such work or the write failed, never throwing into the ending.
   */
  recordClosedOutcome(workId: string, reason: string | null): boolean {
    try {
      if (this.recordEndedOutcome(workId, "closed", reason)) return true;
      this.logTelemetryFailure("work outcome telemetry could not be written", workId, null);
      return false;
    } catch (error) {
      this.logTelemetryFailure("work outcome telemetry could not be written", workId, error);
      return false;
    }
  }

  /** One outcome row from what the store already knows: sessions, wall time, cost, review rounds and the two waits. */
  private recordEndedOutcome(
    workId: string, state: WorkOutcomeTelemetry["state"], reason: string | null, acceptedAt?: string,
  ): boolean {
    const work = this.getWork(workId);
    if (!work) return false;
    const sessions = this.listSessionTelemetry({ workId });
    const events = this.listEvents(workId);
    const at = (kind: string): string | null => {
      const event = events.find((e) => e.kind === kind);
      return event ? event.at : null;
    };
    const created = at("created");
    const pr = at("pull-request");
    // The wait ends at the acceptance itself: the latest `accepted` event, or the instant of the transition that
    // accepted the work. Never "whatever event happens to be last", which is only right by statement order.
    const merge = state === "accepted"
      ? ([...events].reverse().find((event) => event.kind === "accepted")?.at ?? acceptedAt ?? null)
      : null;
    const elapsed = (from: string | null, to: string | null): number | null => {
      if (!from || !to) return null;
      const ms = Date.parse(to) - Date.parse(from);
      return Number.isFinite(ms) && ms >= 0 ? ms : null;
    };
    // The session ledger is the count and the wall time: it exists whether or not a session's telemetry write landed,
    // so a failed telemetry record can never shrink the work's totals. Cost prefers the telemetry row and falls back
    // to the cost ledger rows for that session.
    const ledger = this.listSessions(workId);
    const bySession = new Map(sessions.map((row) => [row.sessionId, row]));
    let wallMs = 0;
    const costs: number[] = [];
    let costUnknown = false;
    for (const session of ledger) {
      wallMs += sessionWallMs(session);
      const cost = bySession.get(session.sessionId)?.costUsd ?? this.readCost(session);
      // A session whose usage the ledger could not state leaves the work's total unknown: the sum of the others would
      // be a subtotal passed off as the work's cost (rfcclub/anima#715).
      if (cost === null) costUnknown = true;
      else costs.push(cost);
    }
    return this.recordOutcomeTelemetry({
      workId,
      author: work.author,
      state,
      reason: state === "accepted" ? null : boundedReason(reason),
      at: merge ?? this.stamp(),
      sessions: ledger.length,
      wallMs,
      costUsd: costs.length === 0 || costUnknown ? null : Math.round(costs.reduce((sum, v) => sum + v, 0) * 10000) / 10000,
      approvalToPrMs: elapsed(created, pr),
      approvalToMergeMs: merge ? elapsed(created, merge) : null,
      reviewRounds: events.filter((event) => event.kind === "changes-requested").length,
    });
  }

  /**
   * One session's cost from the cost ledger, used when its telemetry record is missing or carries no cost. A read that
   * throws or finds nothing is null: an unobserved fact, never a guess, and never a failed outcome.
   */
  private readCost(session: SessionRecord): number | null {
    if (!this.readSessionCost) return null;
    try {
      return this.readSessionCost(session.workId, session.no)?.costUsd ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Record, durably and before anything moves, that the current block of this work is to be retried with another
   * configured author (rfcclub/anima#801). The work itself is unchanged: a retry whose send fails leaves the work
   * blocked and the request on record, so the next poll resumes the same transfer instead of stranding the work as
   * `queued` with a spent session. The request is keyed by the block it answers, so one block is one transfer.
   *
   * The work's approval digest must be the one being dispatched: a block of an older approval text (the issue was
   * edited and approved again) is not transferred, and the fresh approval starts on its own (rfcclub/anima#801 review).
   */
  requestNoProgressRetry(input: { workId: string; reason: string; author: string; block: number; digest: string }): WorkRecord | null {
    return this.db.transaction((): WorkRecord | null => {
      const work = this.getWork(input.workId);
      if (!work || work.state !== "blocked" || work.blockedReason !== input.reason) return null;
      if (!sameApproval(work, input.digest)) return null;
      if (work.prNumber !== null || work.author === input.author) return null;
      const events = this.listEvents(work.workId);
      if (events.some((event) => event.kind === "no-progress-retry-requested" && retryBlockOf(event.detail) === input.block)) return work;
      this.writeEvent(work.workId, "no-progress-retry-requested", {
        block: input.block, author: input.author, previousAuthor: work.author, reason: input.reason, head: work.prHead,
      });
      return this.mustGet(work.workId);
    }).immediate();
  }

  /**
   * Commit the transfer recorded by `requestNoProgressRetry`, once the replacement start job was accepted: the work
   * moves to the other author and is queued again, and the transfer is recorded as dispatched. The replacement job is
   * stored as the work's start job in the same write, so start-job recovery observes the accepted retry rather than
   * the approval's original job (rfcclub/anima#801 review). A work that moved on (another state, another block,
   * another author) is left alone.
   */
  completeNoProgressRetry(input: { workId: string; block: number; author: string; reason: string; digest: string; jobId: string }): WorkRecord | null {
    return this.db.transaction((): WorkRecord | null => {
      const work = this.getWork(input.workId);
      const events = this.listEvents(input.workId);
      const requested = events.filter((event) => event.kind === "no-progress-retry-requested" &&
        retryBlockOf(event.detail) === input.block).at(-1);
      if (!requested || (requested.detail as { author?: unknown }).author !== input.author) return null;
      if (!work || work.state !== "blocked" || work.blockedReason !== input.reason || work.author === input.author) return null;
      if (!sameApproval(work, input.digest)) return null;
      // The retry job replaces the approval's original job: recovery must observe the job that was just accepted.
      if (input.jobId.trim() === "") return null;
      this.db.run("UPDATE works SET author = ?, state = 'queued', blocked_reason = NULL, start_job_id = ?, updated_at = ? WHERE work_id = ?",
        [input.author, input.jobId, this.stamp(), work.workId]);
      this.writeEvent(work.workId, "no-progress-retry", {
        block: input.block, author: input.author, previousAuthor: work.author, reason: input.reason, head: work.prHead, jobId: input.jobId,
      });
      return this.mustGet(work.workId);
    }).immediate();
  }

  /** Blocks a work that is not already finished or blocked; keeps an earlier blocked reason. */
  private blockIfOpen(workId: string, reason: string): void {
    const w = this.getWork(workId);
    if (!w || w.state === "accepted" || w.state === "blocked") return;
    this.setState(workId, "blocked", reason);
  }

  /** The issue's current approved digest, read again from GitHub. A change blocks the work. */
  observeApproval(workId: string, currentDigest: string): WorkState | null {
    const w = this.getWork(workId);
    if (!w) return null;
    if (w.approvedDigest.toLowerCase() !== currentDigest.toLowerCase()) this.blockIfOpen(workId, "approval changed");
    return this.mustGet(workId).state;
  }

  // ---- sessions and agent budget ----------------------------------------------

  /**
   * Reserves and counts a session before it starts. A work carries no session-count or total-time allowance
   * (rfcclub/anima#776): what is checked is the budget of the agent that carries it. A refusal leaves the work in
   * its non-terminal state and files one budget request, so the agent's works wait instead of ending.
   *
   * One session is still bounded in time by `sessionWallMs`, and a work with an open pull request is bounded by
   * progress: consecutive revise rounds that end without a new head (`maxStalledRounds`).
   */
  /**
   * Open sessions on a profile, derived from the session rows (issue #740): a crash can leave a row open but can
   * never leave a separate counter that disagrees with them.
   */
  openSessionsOnProfile(profile: string, profiles?: WorkConfig["profiles"]): number {
    // A session with no profile belongs to a legacy work, which was never pinned to a profile. It counts on the
    // DEFAULT profile only, and only when it ran on that profile's provider (the rule reserveSession applies to a
    // legacy work). The default is read from `profiles` here rather than passed by the caller, so a legacy session
    // can never be counted against a profile it did not run on.
    const legacyProvider = profiles !== undefined && profile === profiles.defaultProfile
      ? profiles.profiles[profiles.defaultProfile]?.provider : undefined;
    const row = (legacyProvider !== undefined
      ? this.db
        .query("SELECT COUNT(*) AS n FROM work_sessions WHERE ended_at IS NULL AND (profile = ? OR (profile IS NULL AND provider = ?))")
        .get(profile, legacyProvider)
      : this.db
        .query("SELECT COUNT(*) AS n FROM work_sessions WHERE ended_at IS NULL AND profile = ?")
        .get(profile)) as { n: number };
    return row.n;
  }

  /** Open sessions on a provider plan, whatever profile they belong to (issue #740). */
  openSessionsOnProvider(provider: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM work_sessions WHERE provider = ? AND ended_at IS NULL")
      .get(provider) as { n: number };
    return row.n;
  }

  /** Sessions at the end of the work's ledger that ended with `stopCause`, counted back from the latest. */
  trailingStopCause(workId: string, stopCause: string): number {
    let n = 0;
    for (const session of [...this.listSessions(workId)].reverse()) {
      if (session.endedAt === null || session.stopCause !== stopCause) break;
      n += 1;
    }
    return n;
  }

  reserveSession(
    workId: string,
    claim: { domainSignal?: AbortSignal; jobId: string; claimId: string; estimateMs?: number; evidence?: BudgetEvidence; head?: string | null },
    adapter?: string, graceMs = 0,
    kind: "start-work" | "revise" = "start-work",
    admission: {
      switchTo?: { profile: string; provider: string; model: string; reason: string; caps: WorkCaps; maxConcurrentSessions?: number };
      profiles?: WorkConfig["profiles"];
      providerCaps?: WorkConfig["providerCaps"];
      /** The pair and caps of the profile now configured under the work's label (see the unresolved-label repin below). */
      repin?: { provider: string; model: string; caps: WorkCaps };
    } = {},
  ): ReserveResult {
    const domainSignal = claim.domainSignal;
    const reservation = this.db.transaction((): ReserveResult => {
      const w = this.getWork(workId);
      if (!w) return { ok: false, reason: "no-work" };
      if (!RESERVABLE.has(w.state)) return { ok: false, reason: "state" };
      let switchTo = admission.switchTo;
      // A work created blocked for an unknown label holds the default pair beside that label and has no
      // profile-pinned event. Once the label is configured, the first session pins it: the stored pair, caps and the
      // session row then match the profile the summary shows.
      let pinnedNow: { provider: string; model: string; caps: WorkCaps } | undefined;
      if (admission.repin && !switchTo && w.profile !== null && admission.profiles
        && Object.hasOwn(admission.profiles.profiles, w.profile)
        && !this.db.query("SELECT 1 AS one FROM work_events WHERE work_id = ? AND kind IN ('profile-pinned','profile-switch') LIMIT 1").get(workId)) {
        pinnedNow = admission.repin;
        this.db.run("UPDATE works SET provider = ?, model = ?, caps_json = ?, updated_at = ? WHERE work_id = ?",
          [pinnedNow.provider, pinnedNow.model, JSON.stringify(pinnedNow.caps), this.stamp(), workId]);
        this.writeEvent(workId, "profile-pinned", { profile: w.profile, provider: pinnedNow.provider, model: pinnedNow.model, source: "issue-label" });
      }
      // The caller decides the switch outside this transaction; two claims can both read "no switch yet" and
      // both pass one here. The switch is once per work, so it is re-checked where the write happens: a work
      // that already switched keeps the pair it moved to, whatever this caller computed.
      if (switchTo && this.db
        .query("SELECT 1 AS one FROM work_events WHERE work_id = ? AND kind = 'profile-switch' LIMIT 1")
        .get(workId)) {
        switchTo = undefined;
      }
      // A legacy work (no profile) counts against the default profile only when it runs on that profile's provider.
      const dp = admission.profiles?.defaultProfile;
      const workProvider = pinnedNow?.provider ?? w.provider;
      const legacyDefault = dp !== undefined && admission.profiles?.profiles[dp]?.provider === workProvider ? dp : null;
      const profile = switchTo?.profile ?? w.profile ?? legacyDefault;
      const profiles = admission.profiles?.profiles;
      const profileCap = switchTo?.maxConcurrentSessions
        ?? (profile !== null && profiles && Object.hasOwn(profiles, profile)
          ? profiles[profile]?.maxConcurrentSessions : undefined);
      if (profileCap !== undefined && profile !== null && this.openSessionsOnProfile(profile, admission.profiles) >= profileCap) {
        return { ok: false, reason: "profile" };
      }
      const provider = switchTo?.provider ?? workProvider;
      const providerCap = admission.providerCaps && Object.hasOwn(admission.providerCaps, provider)
        ? admission.providerCaps[provider]?.maxConcurrentSessions : undefined;
      if (providerCap !== undefined && this.openSessionsOnProvider(provider) >= providerCap) {
        return { ok: false, reason: "provider" };
      }
      // Capacity checks do not spend budget. A switch takes the alternate's session bounds, not a new grant.
      const caps = switchTo?.caps ?? pinnedNow?.caps ?? w.caps;
      const revise = kind === "revise" || w.prNumber !== null;
      if (revise) {
        const stalled = this.countEventsSince(workId, "revise-round-stalled", "pull-request");
        if (stalled >= caps.maxStalledRounds) {
          this.blockIfOpen(workId, noProgressReason(caps.maxStalledRounds));
          return { ok: false, reason: "stalled" };
        }
      }
      // The estimate a work may carry is shown to a person deciding a request; it never refuses a session (#776).
      // The balance is read and held inside this transaction: a session that is open holds its whole bound, so a
      // second work of the same agent cannot reserve against balance the first already holds (#776 review).
      const budget = this.agentBudget(w.author)!;
      if (budget.remainingMs <= 0) {
        // Only a spent grant is a reason to ask for more (rfcclub/anima#776 review). A zero balance caused entirely by
        // an open session's hold is contention for balance the agent still has: the work waits for the job to be
        // released, but no request is filed — the hold returns when that session closes, early or not.
        if (budget.exhausted) this.fileBudgetRequest(w, claim.evidence, claim.estimateMs);
        return { ok: false, reason: "budget" };
      }
      // One session is bounded by `sessionWallMs` of working time plus the executor's handoff grace; the hold covers the
      // whole hard stop, so the grace is never spent against balance nobody reserved. When the balance cannot cover
      // both, the grace shrinks to what is left: a session is never admitted with a hard stop longer than its hold, or
      // it could run past the agent's grant (rfcclub/anima#776 review).
      const requestedGrace = Math.max(0, Math.floor(graceMs));
      const deadlineMs = Math.min(caps.sessionWallMs, budget.remainingMs);
      const grace = Math.min(requestedGrace, Math.max(0, budget.remainingMs - deadlineMs));
      const heldMs = deadlineMs + grace;
      this.holdBudget(w.author, heldMs);
      const no = w.sessionsUsed + 1;
      const sessionId = id("s");
      // The switch is recorded with the reservation, so a crash can never leave the work moved to the alternate
      // without the event (or the event without the move).
      if (switchTo) {
        this.db.run(
          "UPDATE works SET profile = ?, provider = ?, model = ?, caps_json = ?, updated_at = ? WHERE work_id = ?",
          [switchTo.profile, switchTo.provider, switchTo.model, JSON.stringify(caps), this.stamp(), workId],
        );
        this.writeEvent(workId, "profile-switch", {
          from: w.profile, to: switchTo.profile, provider: switchTo.provider, model: switchTo.model, reason: switchTo.reason,
        });
      }
      const sessionProfile = profile;
      this.db.run(
        `INSERT INTO work_sessions (session_id, work_id, no, job_id, claim_id, generation, deadline_ms, started_at, adapter, grace_ms, held_ms, kind, profile, provider)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sessionId, workId, no, claim.jobId, claim.claimId, w.generation + 1, deadlineMs, this.stamp(), adapter ?? null,
          grace, heldMs, kind, sessionProfile, provider],
      );
      this.db.run(
        "UPDATE works SET sessions_used = ?, generation = ?, state = 'running', blocked_reason = NULL, updated_at = ? WHERE work_id = ?",
        [no, w.generation + 1, this.stamp(), workId],
      );
      // A work that starts a session is running again: a blocked outcome left by an earlier attempt is stale.
      this.clearOutcome(workId);
      // `head` is the work's recorded pull request head, which the revise round compares against. `startHead` is the
      // tree's own HEAD when the session started: the only honest baseline for a work without a pull request, and the
      // one an automatic budget grant is proven against (rfcclub/anima#776 review).
      // The agent's most recent grant decision when this session starts, whichever work it was made on: grants extend
      // one shared agent budget, so a session that started before a later grant is not progress under that grant
      // (rfcclub/anima#776 review).
      const grantSeq = this.latestGrantSeq(w.author);
      this.writeEvent(workId, "session-reserved", {
        no, jobId: claim.jobId, claimId: claim.claimId, deadlineMs, head: w.prHead, startHead: claim.head ?? null,
        grantSeq, agent: w.author, ...(sessionProfile ? { profile: sessionProfile } : {}),
      });
      // `.immediate()` runs this callback under BEGIN IMMEDIATE and returns what it returns: the profile and provider
      // counts read above and the writes below are one locked transaction, so two claims can never both take the same
      // last slot (rfcclub/anima#740 review).
      return { ok: true, session: this.mustSession(sessionId), maxIterations: caps.maxIterationsPerSession, deadlineMs };
    }).immediate();
    if (reservation.ok && domainSignal instanceof AbortSignal) {
      this.domainSessions.set(domainSignal, reservation.session.sessionId);
    }
    return reservation;
  }

  closeSession(sessionId: string, result: { iterations: number; execMs: number; stopCause: string }): void {
    this.db.transaction(() => {
      const s = this.getSession(sessionId);
      if (!s || s.endedAt) return;
      this.db.run(
        "UPDATE work_sessions SET ended_at = ?, stop_cause = ?, iterations = ?, exec_ms = ? WHERE session_id = ?",
        [this.stamp(), result.stopCause, result.iterations, result.execMs, sessionId],
      );
      this.charge(s.workId, result.iterations, result.execMs);
      // Release the hold exactly once (this close) and charge only what the session really used: the hold itself
      // never becomes spending, so an agent is never charged for time it did not run.
      this.settleBudget(this.mustGet(s.workId).author, s.heldMs, result.execMs);
      this.demoteRunning(s.workId);
      this.writeEvent(s.workId, "session-closed", { no: s.no, stopCause: result.stopCause, iterations: result.iterations, execMs: result.execMs });
    })();
  }

  /**
   * Records whether a revise round made progress, once its publication outcome is known (rfcclub/anima#712).
   *
   * The round made progress only when the work's verified pull request head differs from the head reserved when the
   * session started; a duplicate observation of the same head is one round, not two. The work is blocked after
   * `maxStalledRounds` consecutive rounds without a new head.
   *
   * Never called from `closeSession`: the last allowed round can still publish a new head after the session ends, so
   * the consumer calls this after the host publish and the evidence collection.
   */
  recordRoundProgress(sessionId: string): void {
    this.db.transaction(() => {
      const s = this.getSession(sessionId);
      if (!s || !s.endedAt) return;
      const w = this.getWork(s.workId);
      if (!w || w.prNumber === null) return;
      const events = this.listEvents(s.workId);
      // One round is counted once, however often the caller asks.
      if (events.some((event) => event.kind === "revise-round-counted" && (event.detail as { sessionId?: string }).sessionId === sessionId)) return;
      const reserved = events.find((event) => event.kind === "session-reserved" && (event.detail as { no?: number }).no === s.no);
      const reservedHead = ((reserved?.detail as { head?: string | null } | undefined)?.head ?? null)?.toLowerCase() ?? null;
      const head = w.prHead?.toLowerCase() ?? null;
      this.writeEvent(s.workId, "revise-round-counted", { no: s.no, sessionId, reservedHead, head });
      // The reserved head is the only honest comparison; without heads on both sides nothing is claimed either way.
      if (!reservedHead || !head || head !== reservedHead) return;
      this.writeEvent(s.workId, "revise-round-stalled", { no: s.no, sessionId, head });
      if (this.countEventsSince(s.workId, "revise-round-stalled", "pull-request") >= w.caps.maxStalledRounds) {
        this.blockIfOpen(s.workId, noProgressReason(w.caps.maxStalledRounds));
      }
    })();
  }

  /**
   * After a restart: every session still open ended without a record. Charge each its whole
   * deadline and its whole iteration allowance (the outcome is unknown, so the safe charge is
   * the maximum) and flag it. Returns the sessions it closed.
   */
  recoverOpenSessions(): SessionRecord[] {
    return this.db.transaction(() => {
      const open = (this.db.query("SELECT * FROM work_sessions WHERE ended_at IS NULL ORDER BY started_at").all() as Row[]).map(toSession);
      for (const s of open) {
        const w = this.mustGet(s.workId);
        // A provided session never spends the in-process allowance (anima #741): a crash ends it at its last accepted
        // checkpoint, hands the work back with that note, and charges nothing to the work's session or wall counters.
        const provided = this.sessionAdapter(s.sessionId) === "provided";
        // The handoff grace runs only after the working deadline, so a session that crashed before it is charged the deadline alone.
        const elapsedMs = this.now() - Date.parse(s.startedAt);
        const chargedMs = provided ? 0 : s.deadlineMs + (elapsedMs > s.deadlineMs ? s.graceMs : 0);
        const iterations = provided ? 0 : w.caps.maxIterationsPerSession;
        this.db.run(
          "UPDATE work_sessions SET ended_at = ?, stop_cause = ?, iterations = ?, exec_ms = ?, ended_unknown = 1 WHERE session_id = ?",
          [this.stamp(), provided ? "interrupted" : "unknown", iterations, chargedMs, s.sessionId],
        );
        this.charge(s.workId, iterations, chargedMs);
        // A provided session holds no agent budget (anima #741): it never spends the in-process allowance, so it
        // has no held time to settle either.
        if (!provided) this.settleBudget(w.author, s.heldMs, chargedMs);
        this.demoteRunning(s.workId);
        if (provided) {
          const last = this.lastCheckpoint(s.workId);
          this.writeEvent(s.workId, "provided-handoff", {
            sessionId: s.sessionId, cause: "silent", ...(last ? { head: last.head, note: last.note, seq: last.seq } : {}),
          });
        }
        this.writeEvent(s.workId, "session-recovered", { no: s.no, chargedMs, outcome: "unknown", ...(provided ? { lane: "provided" } : {}) });
      }
      return open.map((s) => this.mustSession(s.sessionId));
    })();
  }

  private charge(workId: string, iterations: number, execMs: number): void {
    this.db.run(
      "UPDATE works SET iterations_used = iterations_used + ?, exec_ms_used = exec_ms_used + ?, updated_at = ? WHERE work_id = ?",
      [iterations, execMs, this.stamp(), workId],
    );
  }

  private demoteRunning(workId: string): void {
    this.db.run("UPDATE works SET state = 'checkpointed', updated_at = ? WHERE work_id = ? AND state = 'running'", [this.stamp(), workId]);
  }

  // ---- agent budget (rfcclub/anima#776) ---------------------------------------

  /** The agent's budget row, created with the default grant on first use. Never attached to a work. */
  private ensureBudget(agent: string, grantMs = this.budget.defaultGrantMs): void {
    this.db.run(
      "INSERT OR IGNORE INTO agent_budgets (agent, granted_ms, spent_ms, updated_at) VALUES (?, ?, 0, ?)",
      [agent, grantMs, this.stamp()],
    );
  }

  /**
   * The agent's budget, in session execution time. A missing agent is created with the default grant.
   * `remainingMs` is what is neither spent nor held by an open session, so two works of one agent can never reserve
   * the same balance (rfcclub/anima#776 review).
   */
  agentBudget(agent: string): AgentBudget {
    this.ensureBudget(agent);
    const r = this.db.query("SELECT agent, granted_ms, spent_ms, held_ms FROM agent_budgets WHERE agent = ?").get(agent) as Row;
    return toAgentBudget(r);
  }

  /** Every agent with a budget row, for the status surface. */
  listAgentBudgets(): AgentBudget[] {
    return (this.db.query("SELECT agent, granted_ms, spent_ms, held_ms FROM agent_budgets ORDER BY agent").all() as Row[])
      .map(toAgentBudget);
  }

  private chargeBudget(agent: string, execMs: number): void {
    this.ensureBudget(agent);
    this.db.run("UPDATE agent_budgets SET spent_ms = spent_ms + ?, updated_at = ? WHERE agent = ?", [Math.max(0, Math.floor(execMs)), this.stamp(), agent]);
  }

  /** Hold part of the agent's balance for one open session; it is neither spendable nor spent until released. */
  private holdBudget(agent: string, heldMs: number): void {
    this.ensureBudget(agent);
    this.db.run("UPDATE agent_budgets SET held_ms = held_ms + ?, updated_at = ? WHERE agent = ?", [Math.max(0, Math.floor(heldMs)), this.stamp(), agent]);
  }

  /**
   * Release a session's hold exactly once, then charge what it actually used — never more than the hold, so a session
   * can never spend past the balance reserved for it (rfcclub/anima#776 review). A record written before the hold
   * existed (`heldMs` 0) keeps its old charge, because there is no bound it could be capped at.
   */
  private settleBudget(agent: string, heldMs: number, execMs: number): void {
    this.ensureBudget(agent);
    const held = Math.max(0, Math.floor(heldMs));
    const charged = held > 0 ? Math.min(Math.max(0, Math.floor(execMs)), held) : Math.max(0, Math.floor(execMs));
    this.db.run(
      "UPDATE agent_budgets SET held_ms = MAX(0, held_ms - ?), spent_ms = spent_ms + ?, updated_at = ? WHERE agent = ?",
      [held, charged, this.stamp(), agent],
    );
  }

  private toBudgetRequest(r: Row): BudgetRequest {
    return {
      requestId: r.request_id as string,
      workId: r.work_id as string,
      agent: r.agent as string,
      requestedMs: r.requested_ms as number,
      evidence: JSON.parse(r.evidence_json as string) as BudgetEvidence,
      status: r.status as BudgetRequestStatus,
      needsPerson: (r.needs_person as number) === 1,
      grantedBy: (r.granted_by as string | null) ?? null,
      filedAt: r.filed_at as string,
      decidedAt: (r.decided_at as string | null) ?? null,
    };
  }

  /** Every budget request filed by an agent, newest first. */
  listBudgetRequests(agent: string): BudgetRequest[] {
    return (this.db.query("SELECT * FROM budget_requests WHERE agent = ? ORDER BY filed_at DESC, rowid DESC").all(agent) as Row[])
      .map((r) => this.toBudgetRequest(r));
  }

  getBudgetRequest(requestId: string): BudgetRequest | null {
    const r = this.db.query("SELECT * FROM budget_requests WHERE request_id = ?").get(requestId) as Row | null;
    return r ? this.toBudgetRequest(r) : null;
  }

  /**
   * Pending requests a person must decide that nobody has told a person about yet (rfcclub/anima#776). A request the
   * automatic rule declined stays listed here until `markBudgetRequestNotified`, so a later tick cannot tell the owner
   * the same request twice. The work keeps waiting meanwhile; only the notice is done.
   */
  budgetRequestsNeedingPerson(): BudgetRequest[] {
    return (this.db.query(
      "SELECT * FROM budget_requests WHERE status = 'pending' AND needs_person = 1 AND notified_at IS NULL ORDER BY filed_at, rowid",
    ).all() as Row[]).map((r) => this.toBudgetRequest(r));
  }

  /**
   * Pending requests the automatic rule has not looked at yet (rfcclub/anima#776). The production lane evaluates each
   * of these once per request: a later tick never re-decides one, so a grant is never paid twice.
   */
  pendingBudgetRequests(): BudgetRequest[] {
    return (this.db.query(
      "SELECT * FROM budget_requests WHERE status = 'pending' AND evaluated_at IS NULL ORDER BY filed_at, rowid LIMIT 20",
    ).all() as Row[]).map((r) => this.toBudgetRequest(r));
  }

  /** Records that a person was told about a request, so no later tick tells them again. */
  markBudgetRequestNotified(requestId: string): void {
    this.db.run("UPDATE budget_requests SET notified_at = ? WHERE request_id = ?", [this.stamp(), requestId]);
  }

  /** The work's request that is still waiting on a decision, if any. The one place both filing paths agree on. */
  private openBudgetRequest(workId: string): BudgetRequest | null {
    const row = this.db.query(
      "SELECT * FROM budget_requests WHERE work_id = ? AND status = 'pending' ORDER BY filed_at, rowid LIMIT 1",
    ).get(workId) as Row | null;
    return row ? this.toBudgetRequest(row) : null;
  }

  /**
   * Files one request when a session is refused because the agent's budget is spent (rfcclub/anima#776).
   *
   * Idempotent per work across job reclaims: while a request is pending the same row is returned, so a reclaim asks
   * nothing new behind a decision still waiting. A refused request is a decision, not an open request: the next
   * reservation of the waiting work files a fresh one (rfcclub/anima#776 review), which is marked as needing a person
   * because a person's refusal is never overridden by the automatic rule.
   *
   * The evidence is what the agent can show (commits, the head it stopped on, what is left); the estimate a work may
   * carry is never carried as the amount asked for, because it is not a budget and never a reason to refuse.
   */
  private fileBudgetRequest(w: WorkRecord, evidence?: BudgetEvidence, estimateMs?: number): BudgetRequest {
    // Any open request, not only the newest row: a decision that sorts after a still-open request by `filed_at` (a
    // clock that stepped back between them) must not hide it and let this path file a second one (#776 review).
    const open = this.openBudgetRequest(w.workId);
    if (open) return open;
    const last = this.db.query("SELECT * FROM budget_requests WHERE work_id = ? ORDER BY filed_at DESC, rowid DESC LIMIT 1")
      .get(w.workId) as Row | null;
    const requestId = id("br");
    const shown: BudgetEvidence = {
      done: evidence?.done ?? null,
      left: evidence?.left ?? null,
      head: evidence?.head ?? w.prHead,
      // Carried as context for the decision, never as the amount asked for: a work's estimate is not a budget.
      estimateMs: Number.isSafeInteger(estimateMs) && (estimateMs as number) > 0 ? (estimateMs as number) : null,
    };
    // A refusal is a decision on that request only, and it holds until the agent shows it moved on: nothing ran since
    // the refusal means nothing new to judge, so the fresh request goes to a person (the automatic rule must not grant
    // what someone already refused). Only a session that both started and ended after the refusal, on a new HEAD,
    // proves the agent ran under the new decision; the evidence is judged against that session's own starting HEAD, so
    // a request cannot ride on what a session from before the refusal showed (rfcclub/anima#776 review).
    const needsPerson = this.refusalHolds(w.workId, last, shown.head) ? 1 : 0;
    // The amount asked for is the deployment's default grant; the estimate above is only shown to whoever decides.
    const requestedMs = this.budget.defaultGrantMs;
    try {
      this.db.run(
        `INSERT INTO budget_requests (request_id, work_id, agent, requested_ms, evidence_json, status, needs_person, filed_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
        [requestId, w.workId, w.author, requestedMs, JSON.stringify(redact(shown)), needsPerson, this.stamp()],
      );
    } catch (error) {
      // Another writer opened this work's request between the read and this insert; the unique index refuses the
      // duplicate, and the row it already filed is the one open request. Only a genuine failure is rethrown.
      const raced = this.openBudgetRequest(w.workId);
      if (raced) return raced;
      throw error;
    }
    this.writeEvent(w.workId, "budget-requested", { requestId, agent: w.author, requestedMs });
    return this.getBudgetRequest(requestId)!;
  }

  /**
   * Files the request for a work whose session ended with the agent's budget spent (rfcclub/anima#776): the work is
   * unfinished and waits, so the request exists before the next claim is refused. Idempotent exactly like the refusal
   * path, so a reclaim, a later session end and the refusal itself all end on one request.
   */
  requestSpentBudget(workId: string, evidence?: BudgetEvidence, estimateMs?: number): BudgetRequest {
    return this.fileBudgetRequest(this.mustGet(workId), evidence, estimateMs);
  }

  /** Recheck the shared ledger at the point of filing; a grant may land while the consumer awaits the remote PR check. */
  requestSpentBudgetIfExhausted(workId: string, evidence?: BudgetEvidence): BudgetRequest | null {
    return this.db.transaction(() => {
      const work = this.mustGet(workId);
      return this.agentBudget(work.author).exhausted ? this.fileBudgetRequest(work, evidence) : null;
    }).immediate();
  }

  /**
   * Whether a refusal on the work's latest request still holds for a request showing `head` as its evidence: true
   * unless a session that started *and* ended after the refusal stopped on a HEAD other than the one it started from.
   *
   * A reservation alone is not proof: a session that was already running when the refusal was written ends afterwards
   * and reports the HEAD it stopped on, which says nothing about what the agent did since the decision, and a session
   * still running has not shown anything yet. The baseline is that ending session's own starting HEAD, never the
   * evidence of an earlier grant or an earlier session, so a fresh request can never ride on pre-refusal work
   * (rfcclub/anima#776 review). It is what lets a refusal hold until the agent runs again.
   */
  private refusalHolds(workId: string, last: Row | null, head: string | null): boolean {
    if (last?.status !== "refused") return false;
    const refused = this.listEvents(workId).find((event) => event.kind === "budget-refused" &&
      (event.detail as { requestId?: unknown } | null)?.requestId === last.request_id);
    if (!refused) return false;
    return !this.endedSessionShowsProgressSince(workId, refused.seq, head);
  }

  /**
   * Whether a session that started after `afterSeq` has already ended on the very HEAD the request shows.
   *
   * The evidence must be the HEAD the host itself recorded when that session ended (its trusted stop record), never a
   * hash the caller chose: any different hash is a claim nobody verified, and a session that ended where it started
   * moved nothing. A session that is only reserved, an untrusted or missing stop record, and an unknown starting HEAD
   * all prove nothing either, so they never count as progress (rfcclub/anima#776 review).
   */
  private endedSessionShowsProgressSince(workId: string, afterSeq: number, head: string | null): boolean {
    const shown = head?.toLowerCase() ?? null;
    if (!shown) return false;
    const ended = this.endedSessionSince(workId, afterSeq);
    if (!ended) return false;
    const { startHead, endHead } = ended;
    return startHead !== null && endHead !== null && endHead !== startHead && shown === endHead;
  }

  /**
   * The latest session reserved at or after `afterSeq` that has already ended, with the HEAD it started from and the
   * HEAD the host recorded it ended on (its trusted stop record); null when no such session ended.
   *
   * A session that is still open is skipped: its reservation is not evidence of anything it has not shown yet. The
   * ending HEAD is read from the stop record, never from what a caller reports, so a request cannot invent progress
   * by naming an unrelated commit (rfcclub/anima#776 review).
   */
  private endedSessionSince(workId: string, afterSeq = 0):
    { startHead: string | null; endHead: string | null; grantSeq: number } | null {
    const events = this.listEvents(workId);
    const closed = new Map<number, number>();
    for (const event of events) {
      if (event.kind !== "session-closed" && event.kind !== "session-recovered") continue;
      const no = (event.detail as { no?: unknown } | null)?.no;
      if (typeof no === "number" && !closed.has(no)) closed.set(no, event.seq);
    }
    const sessions = new Map(this.listSessions(workId).map((s) => [s.no, s.sessionId]));
    let latest: { startHead: string | null; endHead: string | null; grantSeq: number } | null = null;
    for (const event of events) {
      if (event.kind !== "session-reserved" || event.seq <= afterSeq) continue;
      const detail = event.detail as { no?: unknown; startHead?: string | null; grantSeq?: unknown } | null;
      const no = detail?.no;
      if (typeof no !== "number") continue;
      const closedAt = closed.get(no);
      if (closedAt === undefined || closedAt <= event.seq) continue;
      const sessionId = sessions.get(no);
      latest = {
        startHead: detail?.startHead?.toLowerCase() ?? null,
        endHead: sessionId ? this.trustedEndHead(sessionId) : null,
        // A record written before the grant sequence existed proves no grant either: 0.
        grantSeq: typeof detail?.grantSeq === "number" ? detail.grantSeq : 0,
      };
    }
    return latest;
  }

  /**
   * The HEAD a session was recorded as ending on, from its stop record. Only a trusted, observed HEAD counts: a
   * marker such as `unknown` or `untrusted`, an interrupted record, and a missing record all prove nothing.
   */
  private trustedEndHead(sessionId: string): string | null {
    const stop = this.getStop(sessionId);
    if (!stop || !stop.trusted || stop.interrupted) return null;
    return /^[0-9a-f]{40}$/i.test(stop.head) ? stop.head.toLowerCase() : null;
  }

  /**
   * Files a budget request with the evidence the agent collected (what is done, what is left, the head it stopped on).
   *
   * One work never has two open requests: while one is pending the same row is returned, exactly as the refusal path
   * does, so a caller cannot file a second request behind a decision still waiting (rfcclub/anima#776 review). The
   * read and the insert share a transaction, so two callers at once cannot both find the work open.
   */
  requestBudget(input: { workId: string; agent: string; requestedMs: number; evidence: BudgetEvidence }): BudgetRequest {
    const w = this.mustGet(input.workId);
    if (w.author !== input.agent) throw new Error(`budget request refused: ${input.agent} does not carry ${input.workId}`);
    if (!Number.isSafeInteger(input.requestedMs) || input.requestedMs <= 0) {
      throw new RangeError(`budget request amount must be a positive integer, got ${String(input.requestedMs)}`);
    }
    return this.db.transaction((): BudgetRequest => {
      const open = this.openBudgetRequest(input.workId);
      if (open) return open;
      // A request filed by the agent itself behind a refusal is subject to the same rule as the refusal path: it goes
      // to a person unless a session that started and ended after the refusal stopped on a new HEAD
      // (rfcclub/anima#776 review).
      const last = this.db.query("SELECT * FROM budget_requests WHERE work_id = ? ORDER BY filed_at DESC, rowid DESC LIMIT 1")
        .get(input.workId) as Row | null;
      const needsPerson = this.refusalHolds(input.workId, last, input.evidence.head) ? 1 : 0;
      const requestId = id("br");
      this.db.run(
        `INSERT INTO budget_requests (request_id, work_id, agent, requested_ms, evidence_json, status, needs_person, filed_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
        [requestId, input.workId, input.agent, input.requestedMs, JSON.stringify(redact(input.evidence)), needsPerson, this.stamp()],
      );
      this.writeEvent(input.workId, "budget-requested", { requestId, agent: input.agent, requestedMs: input.requestedMs });
      return this.getBudgetRequest(requestId)!;
    }).immediate();
  }

  /** The only manual mutation entry point; identity and role never come from the command body. */
  decideBudgetFromMesh(source: A2AInboxRequest): BudgetRequest {
    const sender = verifiedMeshSender(source);
    const policy = this.budgetDecisionPolicy;
    if (!sender || !policy) throw new BudgetDecisionRejected("verified Mesh decision sender required");
    const decision = parseBudgetDecision(source.body);
    return this.db.transaction(() => {
      const existing = this.getBudgetRequest(decision.requestId);
      if (!existing) throw new BudgetDecisionRejected("budget request not found");
      const role = policy(sender, existing.agent);
      if (!role || sender.toLowerCase() === existing.agent.toLowerCase()) {
        throw new BudgetDecisionRejected("sender is not permitted to decide this request");
      }
      // The inbox can redeliver after a lost acknowledgement. A terminal request can never add another grant.
      const expected = decision.action === "grant" ? "granted" : "refused";
      if (existing.status === expected && existing.grantedBy === sender) return existing;
      if (existing.status !== "pending") throw new BudgetDecisionRejected(`budget request is ${existing.status}`);
      return decision.action === "grant"
        ? this.#grantBudgetRequest(decision.requestId, { grantedBy: sender, grantMs: decision.grantMs, role })
        : this.#refuseBudgetRequest(decision.requestId, { refusedBy: sender, reason: decision.reason });
    }).immediate();
  }

  /**
   * Grants a request and extends the agent's budget by the granted amount. The granter is recorded; the requesting
   * agent never grants its own. An orchestrating agent may grant only as many requests as the deployment allows
   * (`orchestratorGrantMax`); anything beyond that goes to a person (`role: "owner"`). Returns the granted request,
   * or throws when it is no longer pending or the granter has no grant left.
   */
  #grantBudgetRequest(requestId: string, input: { grantedBy: string; grantMs?: number; role?: GrantRole }): BudgetRequest {
    return this.db.transaction(() => {
      const request = this.getBudgetRequest(requestId);
      if (!request) throw new Error(`budget request ${requestId} not found`);
      if (request.status !== "pending") throw new Error(`budget request ${requestId} is ${request.status}`);
      if (input.grantedBy.trim() === "" || input.grantedBy === request.agent) {
        throw new Error("budget grant refused: the requesting agent cannot grant its own budget");
      }
      // Past the orchestrating agent's own allowance only a person (the owner) may grant (#776). The count is taken
      // against the decision sequence this grant will receive, so it reflects the decisions made before it.
      const role: GrantRole = input.role ?? "orchestrator";
      const decidedSeq = this.nextDecisionSeq();
      if (role === "orchestrator" && this.orchestratorGrantsBefore(request.agent, decidedSeq) >= this.budget.orchestratorGrantMax) {
        throw new BudgetDecisionRejected("budget grant refused: only the owner may grant beyond the orchestrating agent's allowance");
      }
      const grantMs = input.grantMs ?? request.requestedMs;
      // The amount is validated here, not only by the CLI parser: this is the public store boundary, so a negative
      // amount must not shrink a grant and a fractional or unsafe one must not corrupt the ledger (#776 review).
      if (!Number.isSafeInteger(grantMs) || grantMs <= 0) {
        throw new RangeError(`budget grant amount must be a positive integer, got ${String(grantMs)}`);
      }
      this.ensureBudget(request.agent);
      // The stored total stays a safe integer too: an amount that would overflow it is refused before any write.
      const total = this.agentBudget(request.agent).grantedMs + grantMs;
      if (!Number.isSafeInteger(total)) {
        throw new RangeError(`budget grant of ${String(grantMs)} would overflow the agent's ledger`);
      }
      this.db.run("UPDATE agent_budgets SET granted_ms = ?, updated_at = ? WHERE agent = ?", [total, this.stamp(), request.agent]);
      this.db.run("UPDATE budget_requests SET status = 'granted', granted_by = ?, granted_role = ?, decided_at = ?, decided_seq = ?, needs_person = 0 WHERE request_id = ?",
        [input.grantedBy, role, this.stamp(), decidedSeq, requestId]);
      this.writeEvent(request.workId, "budget-granted", { requestId, agent: request.agent, grantMs, grantedBy: input.grantedBy });
      return this.getBudgetRequest(requestId)!;
    })();
  }

  /** Refuses a request without ending the work: its works keep waiting and stay listed with the reason. */
  #refuseBudgetRequest(requestId: string, input: { refusedBy: string; reason?: string }): BudgetRequest {
    return this.db.transaction(() => {
      const request = this.getBudgetRequest(requestId);
      if (!request) throw new Error(`budget request ${requestId} not found`);
      if (request.status !== "pending") throw new Error(`budget request ${requestId} is ${request.status}`);
      this.db.run("UPDATE budget_requests SET status = 'refused', granted_by = ?, decided_at = ?, decided_seq = ?, needs_person = 0 WHERE request_id = ?",
        [input.refusedBy, this.stamp(), this.nextDecisionSeq(), requestId]);
      this.writeEvent(request.workId, "budget-refused", { requestId, refusedBy: input.refusedBy, reason: input.reason ?? null });
      return this.getBudgetRequest(requestId)!;
    })();
  }

  /**
   * The automatic grant rule (rfcclub/anima#776): a request that shows progress since the previous grant and stays
   * within the ceiling is granted here, up to `autoGrantMax` in a row. A request without progress, or above the
   * ceiling, is marked as needing a person and left pending. Nothing is granted twice; a request that already left
   * `pending` is returned unchanged.
   */
  autoDecideBudgetRequest(requestId: string, budget: BudgetConfig = this.budget): BudgetRequest {
    return this.db.transaction(() => {
      const request = this.getBudgetRequest(requestId);
      if (!request) throw new Error(`budget request ${requestId} not found`);
      // One evaluation per request: a request the rule already looked at is left exactly as it decided, so a later
      // tick neither grants it twice nor tells the person about it again (rfcclub/anima#776 review).
      if (request.status !== "pending" || this.evaluated(requestId)) return request;
      this.db.run("UPDATE budget_requests SET evaluated_at = ? WHERE request_id = ?", [this.stamp(), requestId]);
      const withinCeiling = request.requestedMs <= budget.ceilingMs;
      const progress = this.requestShowsProgress(request);
      // The limit is the agent's own ledger, not one work's request history: a work cannot buy extra automatic
      // grants by being a different work (rfcclub/anima#776 review).
      const autoGrants = this.countConsecutiveAutoGrants(request.agent);
      // A request filed behind a refusal already went to a person; the rule leaves it there.
      if (request.needsPerson || !withinCeiling || !progress || autoGrants >= budget.autoGrantMax) {
        this.db.run("UPDATE budget_requests SET needs_person = 1 WHERE request_id = ?", [requestId]);
        return this.getBudgetRequest(requestId)!;
      }
      return this.#grantBudgetRequest(requestId, { grantedBy: "auto", role: "auto" });
    })();
  }

  /** The next decision sequence: one higher than any decision made so far, so decision order is total. */
  private nextDecisionSeq(): number {
    const row = this.db.query("SELECT COALESCE(MAX(decided_seq), 0) AS n FROM budget_requests").get() as { n: number };
    return (row.n ?? 0) + 1;
  }

  /** Whether the automatic rule already looked at this request (granted, refused or left for a person). */
  private evaluated(requestId: string): boolean {
    const row = this.db.query("SELECT evaluated_at FROM budget_requests WHERE request_id = ?").get(requestId) as
      { evaluated_at: string | null } | null;
    return Boolean(row?.evaluated_at);
  }

  /**
   * Progress since the previous grant: a HEAD the host recorded when a session of this work ended, which differs from
   * the HEAD that session started from, and whose session started after the agent's most recent grant.
   *
   * The reported HEAD must be one the host itself observed at a session end (its trusted stop record) and must be the
   * work's latest such end: a commit hash the caller chose proves nothing, and a session that ended where it started
   * moved nothing. The baseline is the agent's latest grant, on whichever work it was made, because the grants extend
   * one shared agent budget: a session that started before that decision proves nothing about what the agent did
   * under it, even when the host recorded where it ended. The tree's own HEAD when the session was reserved
   * (`startHead`) is not that baseline — it only tells whether the session moved at all — and the pull request head is
   * never a baseline either: a work without a pull request records none, and a no-commit session there would report
   * its unchanged base HEAD and be mistaken for progress (rfcclub/anima#776 review). A work whose latest ended session
   * recorded no baseline proves nothing, so such a request goes to a person rather than being granted on a head that
   * may predate the agent's grant. An agent that has never been granted is measured against the work alone.
   */
  private requestShowsProgress(request: BudgetRequest): boolean {
    const head = request.evidence.head?.toLowerCase() ?? null;
    if (!head) return false;
    // Only a HEAD the host recorded at a session end counts, and only when that session moved (#776 review).
    const ended = this.endedSessionSince(request.workId, 0);
    if (!ended || ended.endHead === null || ended.endHead !== head) return false;
    if (ended.startHead === null || ended.startHead === head) return false;
    // The baseline is the agent's most recent grant, on whichever work it was made: the grants extend one shared
    // agent budget, so a grant on another work is a grant all the same (rfcclub/anima#776 review). A session that
    // started before that decision proves nothing about what the agent did under it, even when the host recorded
    // where it ended.
    const grant = this.latestGrantSeq(request.agent, request.requestId);
    if (grant === 0) return true;
    return ended.grantSeq >= grant;
  }

  /**
   * The decision sequence of the agent's most recent grant, over its whole ledger and on whichever work it was made;
   * 0 when the agent has never been granted. The request being decided is excluded, since a grant it might receive is
   * not what its evidence must be measured against (rfcclub/anima#776 review).
   */
  private latestGrantSeq(agent: string, exceptRequestId?: string): number {
    const row = this.db.query(
      `SELECT COALESCE(MAX(decided_seq), 0) AS n FROM budget_requests
       WHERE agent = ? AND status = 'granted' AND decided_seq IS NOT NULL AND request_id <> ?`,
    ).get(agent, exceptRequestId ?? "") as { n: number };
    return row.n ?? 0;
  }

  /**
   * Grants of this agent by one granter since the last decision by anyone else, counted by decision order
   * (`decided_seq`), never by the row order a request happened to be filed in: two requests resolved out of order
   * must not let a granter slip past its cap (rfcclub/anima#776 review).
   */
  private orchestratorGrantsBefore(agent: string, seq: number): number {
    const decided = this.db.query(
      `SELECT granted_role, status FROM budget_requests
       WHERE agent = ? AND decided_seq IS NOT NULL AND decided_seq < ? ORDER BY decided_seq DESC`,
    ).all(agent, seq) as Array<{ granted_role: string | null; status: string }>;
    let count = 0;
    for (const earlier of decided) {
      if (earlier.status === "granted" && earlier.granted_role === "orchestrator") count++;
      else break;
    }
    return count;
  }

  /**
   * How many of this agent's most recent decisions were automatic grants, over the agent's whole ledger: the cap is
   * what keeps a run from being extended for ever, so a second work must not reset it (rfcclub/anima#776 review).
   * Decisions are ordered by `decided_seq`, the order they were made in.
   */
  private countConsecutiveAutoGrants(agent: string): number {
    const decided = this.db.query(
      "SELECT status, granted_role FROM budget_requests WHERE agent = ? AND decided_seq IS NOT NULL ORDER BY decided_seq DESC",
    ).all(agent) as Array<{ status: string; granted_role: string | null }>;
    let count = 0;
    for (const row of decided) {
      if (row.status === "granted" && row.granted_role === "auto") count++;
      else break;
    }
    return count;
  }

  // ---- stop records (rfcclub/anima#238 slice 5) -------------------------------------------

  /** Records which adapter runs a session, right after it is reserved, so recovery after a crash knows it. */
  setSessionAdapter(sessionId: string, adapter: string): void {
    this.db.run("UPDATE work_sessions SET adapter = ? WHERE session_id = ?", [adapter, sessionId]);
  }

  sessionAdapter(sessionId: string): string | null {
    const r = this.db.query("SELECT adapter FROM work_sessions WHERE session_id = ?").get(sessionId) as { adapter: string | null } | null;
    return r?.adapter ?? null;
  }

  /** Writes a session's stop record once; the first record wins. Returns the stored record. */
  recordStop(stop: Omit<StopRecord, "recordedAt">): StopRecord {
    this.db.run(
      `INSERT OR IGNORE INTO work_stops (session_id, work_id, adapter, stop_cause, cessation, cessation_check, head, status, evidence, trusted, interrupted, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [stop.sessionId, stop.workId, stop.adapter, stop.stopCause, stop.cessation, stop.cessationCheck, stop.head, stop.status, stop.evidence,
        stop.trusted ? 1 : 0, stop.interrupted ? 1 : 0, this.stamp()],
    );
    return this.getStop(stop.sessionId)!;
  }

  getStop(sessionId: string): StopRecord | null {
    const r = this.db.query("SELECT * FROM work_stops WHERE session_id = ?").get(sessionId) as Row | null;
    return r ? toStop(r) : null;
  }

  /**
   * The commit a session started from (rfcclub/anima#715): the trusted stop head of the session just before it, so a
   * session's commits and files are its own and not every earlier session's again. The first session has no earlier
   * stop, so the caller supplies the work's recorded base. `null` when the boundary cannot be established: an earlier
   * session with no trusted checkpoint means the session's own start is unknown, and unknown is reported, not a guess.
   */
  sessionStartSha(workId: string, sessionNo: number): { ok: true; sha: string | null } | { ok: false } {
    if (sessionNo <= 1) return { ok: true, sha: null };
    const previous = this.db
      .query("SELECT session_id FROM work_sessions WHERE work_id = ? AND no = ?")
      .get(workId, sessionNo - 1) as { session_id: string } | null;
    if (!previous) return { ok: false };
    const stop = this.getStop(previous.session_id);
    // A stop that is untrusted, interrupted or carries no commit id leaves no usable boundary.
    if (!stop || !stop.trusted || stop.interrupted || !/^[0-9a-f]{40}$/i.test(stop.head)) return { ok: false };
    return { ok: true, sha: stop.head.toLowerCase() };
  }

  /** The work's latest ended session, whether or not it has a stop record. */
  latestEndedSession(workId: string): SessionRecord | null {
    const r = this.db.query("SELECT * FROM work_sessions WHERE work_id = ? AND ended_at IS NOT NULL ORDER BY no DESC LIMIT 1").get(workId) as Row | null;
    return r ? toSession(r) : null;
  }

  /**
   * Ended sessions that have no stop record: closed by crash recovery, or closed just before a crash that came
   * before their record was written. Run at startup, before any session starts.
   */
  unrecordedEndedSessions(): SessionRecord[] {
    return (this.db.query(
      `SELECT se.* FROM work_sessions se LEFT JOIN work_stops st ON st.session_id = se.session_id
       WHERE se.ended_at IS NOT NULL AND st.session_id IS NULL ORDER BY se.started_at`,
    ).all() as Row[]).map(toSession);
  }

  /** Writes an interrupted stop record and, when given, blocks the work, in one transaction. */
  recordInterruptedStop(stop: Omit<StopRecord, "recordedAt">, blockReason: string | null): StopRecord {
    return this.db.transaction(() => {
      const written = this.recordStop(stop);
      if (blockReason) this.setState(stop.workId, "blocked", blockReason);
      return written;
    })();
  }

  getSession(sessionId: string): SessionRecord | null {
    const r = this.db.query("SELECT * FROM work_sessions WHERE session_id = ?").get(sessionId) as Row | null;
    return r ? toSession(r) : null;
  }

  private mustSession(sessionId: string): SessionRecord {
    const s = this.getSession(sessionId);
    if (!s) throw new Error(`session ${sessionId} not found`);
    return s;
  }

  listSessions(workId: string): SessionRecord[] {
    return (this.db.query("SELECT * FROM work_sessions WHERE work_id = ? ORDER BY no").all(workId) as Row[]).map(toSession);
  }

  /**
   * Read-only preflight of the continuation predicate (rfcclub/anima#682): the same decision the granting write makes,
   * so the host can refuse a checkpoint before it moves the branch. Nothing is written.
   */
  canContinueAfterLimit(input: {
    workId: string; root: string; generation: number; sessionId: string;
    jobType: "start-work" | "revise"; state: "checkpointed" | "blocked";
  }): boolean {
    return this.continuationDecision(input) !== null;
  }

  /**
   * Re-arms a work that a per-work allowance used to end (rfcclub/anima#776). Such a block is not terminal any more:
   * the work returns to `checkpointed` once, for a trusted, proven, uninterrupted limit stop, and the next session is
   * decided by the agent's budget. Nothing is added to any allowance: a work no longer carries one. The caller holds
   * the work lock and has already run the recovery tree checks.
   */
  continueAfterLimit(input: {
    workId: string; root: string; generation: number; sessionId: string;
    jobType: "start-work" | "revise"; state: "checkpointed" | "blocked";
  }): WorkRecord | null {
    return this.db.transaction(() => {
      const decision = this.continuationDecision(input);
      if (!decision) return null;
      const { work, latest } = decision;
      this.db.run("UPDATE works SET state = 'checkpointed', blocked_reason = NULL, updated_at = ? WHERE work_id = ?",
        [this.stamp(), work.workId]);
      // The work runs again, so its earlier blocked outcome is stale: clear it on this direct transition too.
      this.clearOutcome(work.workId);
      this.writeEvent(work.workId, "limit-continuation", { stopCause: latest.stopCause, sessionId: latest.sessionId,
        previousReason: work.blockedReason });
      return this.mustGet(work.workId);
    }).immediate();
  }

  /** The continuation predicate: everything a re-arm needs, or null when the work may not continue. Writes nothing. */
  private continuationDecision(input: {
    workId: string; root: string; generation: number; sessionId: string;
    jobType: "start-work" | "revise"; state: "checkpointed" | "blocked";
  }): { work: WorkRecord; latest: SessionRecord } | null {
    const work = this.getWork(input.workId);
    if (!work || input.jobType !== "start-work" || work.state !== input.state ||
        work.root !== input.root || work.generation !== input.generation) return null;
    // A trusted old stop must not undo a later block for another reason.
    if (work.state === "blocked" && !LIMIT_BLOCK_REASON.test(work.blockedReason ?? "")) return null;
    const sessions = this.listSessions(work.workId);
    const latest = sessions.at(-1);
    if (sessions.length !== work.sessionsUsed || sessions.some((session, i) => session.no !== i + 1 || session.endedAt === null) ||
        !latest || latest.sessionId !== input.sessionId || latest.endedUnknown || latest.generation !== work.generation ||
        (latest.stopCause !== "deadline" && latest.stopCause !== "max_reached")) return null;
    const stop = this.getStop(latest.sessionId);
    if (!stop || stop.workId !== work.workId || !stop.trusted || stop.cessation !== "proven" || stop.interrupted ||
        stop.stopCause !== latest.stopCause) return null;
    // One re-arm per trusted limit stop.
    const continuations = this.listEvents(work.workId).filter((event) => event.kind === "limit-continuation");
    if (continuations.some((event) => (event.detail as { sessionId?: unknown } | null)?.sessionId === latest.sessionId)) return null;
    return { work, latest };
  }

  /**
   * Explicit operator recovery. The caller holds the per-work supervisor lock and supplies the tree check.
   * The write transaction also fences the session/state checks and audit event against another DB writer.
   */
  recoverBlockedWork(input: {
    workId: string; root: string; caps: Partial<WorkCaps>; base: string;
    /** `<root>/quarantine/<event sequence>`, computed here so the move lands where the event says. */
    quarantine: (recoverySeq: number) => string;
    /** Read-only: inspect the tree and plan any generated-file cleanup. Never mutates. */
    plan: (work: WorkRecord, checkpoint: { status: string; dest: string }) =>
      { ok: true; removed: string[]; quarantine: string[] } | { ok: false; reason: string };
    /**
     * Mutating: move the planned untracked paths out of the tree and perform the generated-file cleanup, then
     * re-verify. Runs only after every check passed. `moved` is the receipt recorded in the audit event; `undo`
     * puts every moved byte back when a later check refuses (anima#738).
     */
    apply: (removed: readonly string[], quarantine: readonly string[], dest: string) =>
      { ok: true; removedGenerated: string[]; quarantined: QuarantinedFile[]; undo?: () => void } | { ok: false; reason: string };
  }): WorkRecord {
    // A successful apply has already moved bytes on disk while SQLite can still roll back (a failed audit event, a
    // failed commit). SQLite cannot undo a rename, so the handle is kept here and run on any later throw: the work
    // stays blocked and the tree is byte-identical to before (anima#738 review, lumina).
    let undoAfterApply: (() => void) | null = null;
    try {
      const recovered = this.runRecoverBlockedWork(input, (undo) => { undoAfterApply = undo; });
      undoAfterApply = null;
      return recovered;
    } catch (error) {
      const undo = undoAfterApply as (() => void) | null;
      if (undo) undo();
      throw error;
    }
  }

  private runRecoverBlockedWork(
    input: Parameters<WorkStore["recoverBlockedWork"]>[0],
    keepUndo: (undo: () => void) => void,
  ): WorkRecord {
    return this.db.transaction(() => {
      const work = this.mustGet(input.workId);
      if (work.state !== "blocked") throw new Error(`work ${work.workId} is ${work.state}, not blocked`);
      if (work.root !== input.root) throw new Error("work root changed while acquiring the supervisor lock");

      const sessions = this.listSessions(work.workId);
      if (sessions.some((session) => session.endedAt === null)) throw new Error("recovery refused: an open session remains");
      if (sessions.length !== work.sessionsUsed || sessions.some((session, i) => session.no !== i + 1)) {
        throw new Error("recovery refused: session ledger does not match the usage counter");
      }
      const latest = sessions.at(-1);
      let removedGenerated: string[] = [];
      let quarantined: QuarantinedFile[] = [];
      let quarantineDest: string | null = null;
      let nextCaps: WorkCaps | null = null;
      if (latest) {
        if (latest.endedUnknown) throw new Error("recovery refused: latest session ended with unknown outcome");
        if (latest.generation !== work.generation) throw new Error("recovery refused: session generation does not match the work");
        const stop = this.getStop(latest.sessionId);
        if (!stop || stop.workId !== work.workId) throw new Error("recovery refused: latest session has no stop record");
        if (!latest.stopCause || latest.stopCause === "unknown" || stop.stopCause === "unknown" ||
            stop.stopCause !== latest.stopCause) {
          throw new Error("recovery refused: session and stop causes are unknown or disagree");
        }
        if (!stop.trusted || stop.cessation !== "proven" || stop.interrupted ||
            stop.stopCause === "interrupted" || latest.stopCause === "interrupted") {
          throw new Error("recovery refused: latest stop is interrupted, untrusted, or cessation is unproven");
        }
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(stop.head)) {
          throw new Error("recovery refused: checkpoint head is unavailable");
        }
        // A checkpoint whose only untracked paths were host-generated files is clean (anima#711): those bytes
        // establish nothing, and the check removes them before verifying the tree. Untracked work the operator
        // names for quarantine (anima#738) is the second such case; the plan refuses a status it cannot cover.
        const recoverySeq = this.nextEventSeq();
        const dest = input.quarantine(recoverySeq);
        quarantineDest = dest;
        const planned = input.plan(work, { status: stop.status, dest });
        if (!planned.ok) throw new Error(planned.reason);

        // A work carries no session-count or time allowance any more (#776), so recovery only rebuilds the caps a work
        // still holds; the tree checks are what decide, and they run before anything is removed.
        const caps = loadWorkConfig({ caps: { ...work.caps, ...input.caps } }).caps;

        const applied = input.apply(planned.removed, planned.quarantine, dest);
        if (!applied.ok) throw new Error(applied.reason);
        if (applied.undo) keepUndo(applied.undo);
        removedGenerated = applied.removedGenerated;
        quarantined = applied.quarantined;
        nextCaps = caps;
      } else {
        throw new Error("recovery refused: no session checkpoint is available to compare with the base");
      }

      const caps = nextCaps;
      this.db.run(
        "UPDATE works SET state = 'checkpointed', blocked_reason = NULL, caps_json = ?, updated_at = ? WHERE work_id = ?",
        [JSON.stringify(caps), this.stamp(), work.workId],
      );
      // Operator recovery puts the work back to runnable: its blocked outcome no longer describes it.
      this.clearOutcome(work.workId);
      this.writeEvent(work.workId, "operator-recovery", {
        previousReason: work.blockedReason, previousCaps: work.caps, caps, base: input.base,
        removedGenerated, quarantine: quarantined, quarantineDir: quarantined.length ? quarantineDest : null,
      });
      return this.mustGet(work.workId);
    }).immediate();
  }

  /**
   * Add one explicit retry per recovery. The caller holds the work lock and has checked the tree and GitHub.
   * The transaction binds the request and audit event to the same unchanged checkpoint.
   */
  enqueueRecoveredRevision(input: {
    workId: string; root: string; generation: number; head: string; number: number;
    recoverySeq: number; failedJobId: string; reviewers: string[];
  }): { key: string; inserted: boolean } {
    return this.db.transaction(() => {
      const work = this.mustGet(input.workId);
      const stalledRetry = work.state === "blocked" && work.blockedReason === REVISE_STALLED_REASON;
      if ((work.state !== "checkpointed" && !stalledRetry) || work.root !== input.root || work.generation !== input.generation ||
          work.prNumber !== input.number || work.prHead?.toLowerCase() !== input.head) {
        throw new Error("retry refused: work or recorded PR head changed");
      }
      const sessions = this.listSessions(work.workId);
      const latest = sessions.at(-1);
      const stop = latest && this.getStop(latest.sessionId);
      if (!latest || sessions.length !== work.sessionsUsed ||
          sessions.some((s, index) => s.endedAt === null || s.no !== index + 1) ||
          latest.generation !== work.generation || latest.endedUnknown || !latest.stopCause ||
          !stop || stop.workId !== work.workId || !stop.trusted || stop.cessation !== "proven" || stop.interrupted ||
          stop.stopCause === "unknown" || stop.stopCause === "interrupted" || stop.stopCause !== latest.stopCause ||
          stop.head.toLowerCase() !== input.head || !isCleanStopStatus(stop.status)) {
        throw new Error("retry refused: there is no matching trusted, stopped checkpoint");
      }
      const events = this.listEvents(work.workId);
      const anchorKind = stalledRetry ? "revise-stalled" : "operator-recovery";
      const recovery = events.filter((event) => event.kind === anchorKind).at(-1);
      if (!recovery || recovery.seq !== input.recoverySeq ||
          events.some((event) => event.kind === "session-reserved" && event.seq > recovery.seq)) {
        throw new Error(stalledRetry ? "retry refused: work has no unused revise-stalled event" : "retry refused: work has no unused operator recovery");
      }
      if (stalledRetry) {
        const detail = recovery.detail as { head?: unknown; jobId?: unknown } | null;
        if (typeof detail?.head !== "string" || detail.head.toLowerCase() !== input.head.toLowerCase() ||
            typeof detail?.jobId !== "string" || detail.jobId.toLowerCase() !== input.failedJobId.toLowerCase()) {
          throw new Error("retry refused: failed job does not match the stalled revision");
        }
      }
      const key = stalledRetry
        ? `revise-retry:${work.workId}@${input.head}:stalled:${recovery.seq}`
        : `revise-retry:${work.workId}@${input.head}:recovery:${recovery.seq}`;
      const previous = events.find((event) => event.kind === "operator-revise-retry" &&
        (event.detail as { recoverySeq?: unknown }).recoverySeq === recovery.seq);
      if (previous) {
        const detail = previous.detail as { key?: unknown; failedJobId?: unknown; reviewers?: unknown };
        if (detail.key !== key || detail.failedJobId !== input.failedJobId ||
            JSON.stringify(detail.reviewers) !== JSON.stringify(input.reviewers)) {
          throw new Error("retry refused: a different retry was already requested for this recovery");
        }
        return { key, inserted: false };
      }
      if (!this.enqueueOutbox({
        key, workId: work.workId, purpose: "revise",
        payload: { repo: work.repo, number: input.number, head: input.head, failedJobId: input.failedJobId,
          recoverySeq: recovery.seq, reviewers: input.reviewers },
      })) {
        throw new Error("retry refused: outbox key already exists without the audit event");
      }
      this.writeEvent(work.workId, "operator-revise-retry", {
        key, recoverySeq: recovery.seq, head: input.head, failedJobId: input.failedJobId, reviewers: input.reviewers,
      });
      return { key, inserted: true };
    }).immediate();
  }

  /**
   * Moves a work blocked by an author mismatch back to review once its open pull request verified against the pinned
   * author's own actor (rfcclub/anima#714). `expected` is the work as read before GitHub answered: the transaction reads
   * it again and changes nothing unless it is still blocked with the same reason, author and generation, so a newer
   * decision is never overwritten. A work that already recorded a pull request head recovers only on that same head: a
   * branch that moved on is left for the normal evidence path. The pull request, the state, the audit event and the
   * review operation are committed
   * together, so a crash cannot leave the work in review without its review queued.
   */
  recoverActorMismatch(input: {
    expected: Pick<WorkRecord, "workId" | "state" | "blockedReason" | "author" | "generation" | "prHead">;
    pr: { number: number; head: string; url: string };
    review: { key: string; payload: unknown };
  }): boolean {
    return this.db.transaction((): boolean => {
      const { expected } = input;
      const work = this.getWork(expected.workId);
      if (!work || work.state !== "blocked" || work.state !== expected.state || work.blockedReason !== expected.blockedReason ||
          work.author !== expected.author || work.generation !== expected.generation ||
          work.prHead?.toLowerCase() !== expected.prHead?.toLowerCase() ||
          (work.prHead !== null && work.prHead.toLowerCase() !== input.pr.head.toLowerCase())) {
        return false;
      }
      this.recordPullRequest(work.workId, input.pr);
      this.setState(work.workId, "in-review");
      this.writeEvent(work.workId, "actor-mismatch-recovered", { number: input.pr.number, head: input.pr.head });
      this.enqueueOutbox({ key: input.review.key, workId: work.workId, purpose: "review", payload: input.review.payload });
      return true;
    }).immediate();
  }

  /**
   * Moves a work blocked only because a fallback push's commit was not yet the pull request head back to review once
   * that pull request carries exactly that commit (rfcclub/anima#726). `expected` is the work as read before GitHub
   * answered, and the transaction reads it again and changes nothing unless it is still blocked with the same reason,
   * author and generation. The pushed commit is written as the recorded head: unlike an author-mismatch recovery this
   * block was written before the head was recorded. The pull request, the state, the audit event and the review
   * operation are committed together, so a crash cannot leave the work in review without its review queued.
   */
  recoverFallbackHead(input: {
    expected: Pick<WorkRecord, "workId" | "state" | "blockedReason" | "author" | "generation" | "prHead">;
    pushed: string;
    pr: { number: number; head: string; url: string };
    review: { key: string; payload: unknown };
  }): boolean {
    return this.db.transaction((): boolean => {
      const { expected } = input;
      const work = this.getWork(expected.workId);
      // The work as read before GitHub answered is still the blocked work this recovery was decided for.
      if (!work || work.state !== "blocked" || work.blockedReason !== expected.blockedReason ||
          work.author !== expected.author || work.generation !== expected.generation ||
          work.prHead?.toLowerCase() !== expected.prHead?.toLowerCase() ||
          input.pr.head.toLowerCase() !== input.pushed.toLowerCase()) {
        return false;
      }
      this.recordPullRequest(work.workId, input.pr);
      this.setState(work.workId, "in-review");
      this.writeEvent(work.workId, "fallback-head-recovered", { number: input.pr.number, head: input.pr.head });
      this.enqueueOutbox({ key: input.review.key, workId: work.workId, purpose: "review", payload: input.review.payload });
      return true;
    }).immediate();
  }

  // ---- pull request and outbox -------------------------------------------------

  /** Event sequence also detects a state change that returned to the same visible values. */
  latestEventSequence(workId: string): number {
    const row = this.db.query("SELECT COALESCE(MAX(seq), 0) AS seq FROM work_events WHERE work_id = ?")
      .get(workId) as { seq: number };
    return row.seq;
  }

  private matchesObservation(expected: WorkRecord, eventSeq: number, number: number): boolean {
    const current = this.getWork(expected.workId);
    return Boolean(current && current.state === expected.state && current.blockedReason === expected.blockedReason &&
      current.generation === expected.generation && current.author === expected.author &&
      current.approvedDigest === expected.approvedDigest && current.repo === expected.repo &&
      current.prNumber === expected.prNumber && current.prNumber === number && current.prHead === expected.prHead &&
      this.latestEventSequence(expected.workId) === eventSeq);
  }

  /**
   * Record a moved head and its review intent only if the observed work is still current, and retire the review and
   * revise operations still waiting for an older head of the same pull request in the same transaction
   * (rfcclub/anima#646). A revision queued for a head nobody has any more can only be refused by its author, and a
   * review queued for it reviews code that is gone, so neither is left pending behind the new head.
   */
  recordObservedHead(input: {
    expected: WorkRecord; eventSeq: number; pr: { number: number; head: string; url: string };
    review: { key: string; payload: unknown };
  }): boolean {
    return this.db.transaction(() => {
      const { expected, eventSeq, pr, review } = input;
      if (!this.matchesObservation(expected, eventSeq, pr.number)) return false;
      this.recordPullRequest(expected.workId, pr);
      this.setState(expected.workId, "in-review");
      const retired = this.supersedeOlderHeads(expected.workId, { number: pr.number, head: pr.head });
      this.enqueueOutbox({ ...review, workId: expected.workId, purpose: "review" });
      if (retired.length > 0) this.writeEvent(expected.workId, "head-jobs-retired", { number: pr.number, head: pr.head, keys: retired });
      return true;
    }).immediate();
  }

  /**
   * Close every review and revise operation still pending for another head of the same pull request, and return the
   * keys that were closed. Only operations that were never handed to Mesh are touched: a dispatched job's own
   * lifecycle is what settles it.
   */
  supersedeOlderHeads(workId: string, pr: { number: number; head: string }): string[] {
    const head = pr.head.toLowerCase();
    const retired: string[] = [];
    for (const entry of this.listOutbox(workId)) {
      if (entry.status !== "pending" || (entry.purpose !== "review" && entry.purpose !== "revise")) continue;
      const target = entry.payload as { number?: unknown; head?: unknown } | null;
      if (target?.number !== pr.number || typeof target.head !== "string" || target.head.toLowerCase() === head) continue;
      this.supersedeOutbox(entry.key);
      retired.push(entry.key);
    }
    return retired;
  }

  /**
   * Close every review and revise operation still pending for a work that has ended: accepted, or its pull request
   * closed without merge. There is no head left to review and no author left to revise, so neither may be retried.
   * Confirm, contact and owner-notice rows are never touched: acceptance itself queues a confirmation that still has
   * to run. Returns the keys that were closed; the rows stay in the table as audit and nothing is deleted.
   */
  supersedeTerminalOutbox(workId: string): string[] {
    const retired: string[] = [];
    for (const entry of this.listOutbox(workId)) {
      if (entry.status !== "pending" || (entry.purpose !== "review" && entry.purpose !== "revise")) continue;
      this.supersedeOutbox(entry.key);
      retired.push(entry.key);
    }
    return retired;
  }

  /** Retire a terminal work's pending review/revise operations and record the closed keys once. */
  private retireTerminalOutbox(workId: string, state: "accepted" | "closed"): void {
    const retired = this.supersedeTerminalOutbox(workId);
    if (retired.length > 0) this.writeEvent(workId, "terminal-jobs-retired", { state, keys: retired });
  }


  /**
   * Settle terminal PR evidence without replacing a newer work decision.
   *
   * The acceptance event is appended *before* the state transition: the transition is where the outcome record is
   * written, and its approval-to-merge wait is measured to the acceptance event. Writing the transition first would
   * stamp the outcome with whatever event came before it (often `merge-requested`) and could file the work in the
   * wrong report window.
   *
   * A pull request the reconciler saw closed without merge is how a work ends unfinished: the outcome is the final
   * `closed` row, not the recoverable `blocked` snapshot the transition stores — the work's own state stays
   * `blocked`, so scheduling and recovery keep their rules.
   *
   * Either terminal end retires the review and revise operations still pending for the work: an accepted work or a
   * closed pull request has no head left to review and nobody left to revise.
   */
  settleObservedWork(input: {
    expected: WorkRecord; eventSeq: number; pr: { number: number; head: string; state?: string; merged?: boolean };
    decision: { kind: "blocked"; reason: string } | { kind: "accepted"; approvals: number[] };
  }): boolean {
    return this.db.transaction(() => {
      const { expected, eventSeq, pr, decision } = input;
      if (!this.matchesObservation(expected, eventSeq, pr.number)) return false;
      if (decision.kind === "blocked") {
        if (expected.state === "blocked" && expected.blockedReason === decision.reason) {
          // The same block is written once per tick, but a work already closed stays closed.
          if (pr.state === "closed" && !pr.merged && this.getOutcomeTelemetry(expected.workId)?.state !== "closed") {
            this.recordClosedOutcome(expected.workId, decision.reason);
          }
          if (pr.state === "closed" && !pr.merged) this.retireTerminalOutbox(expected.workId, "closed");
          return true;
        }
        this.setState(expected.workId, "blocked", decision.reason);
        this.writeEvent(expected.workId, "not-accepted", { reason: decision.reason, number: pr.number });
        if (pr.state === "closed" && !pr.merged) {
          this.recordClosedOutcome(expected.workId, decision.reason);
          this.retireTerminalOutbox(expected.workId, "closed");
        }
      } else {
        this.writeEvent(expected.workId, "accepted", { number: pr.number, head: pr.head, approvals: decision.approvals });
        this.setState(expected.workId, "accepted");
        const jobIds = this.listEvents(expected.workId)
          .filter((event) => event.kind === "job-reported")
          .map((event) => (event.detail as { jobId?: string }).jobId)
          .filter((id): id is string => typeof id === "string");
        this.enqueueOutbox({ key: `confirm:${expected.workId}`, workId: expected.workId, purpose: "confirm", payload: { jobIds: [...new Set(jobIds)] } });
        this.retireTerminalOutbox(expected.workId, "accepted");
      }
      return true;
    }).immediate();
  }

  /**
   * Records that GitHub answered the work's recorded pull request number does not exist (rfcclub/anima#1261): a final
   * answer, written once per recorded number so a later tick reads it from the work's own events instead of asking
   * GitHub again. Every operation still pending for that number (whatever its purpose) are retired in the same step: there
   * is no pull request left to review or revise, and their retry would keep asking GitHub for the number on every
   * tick. Returns true when this call wrote the record.
   *
   * No gdp-wired law: gdp-wired is declared in package.json but not installed in this tree, and no law or seal-gate
   * setup exists to extend, so a law cannot be proven here. The rule is a monotone record over the work's own events
   * (one `pull-request-missing` per number, re-opened only by recording the pull request again) and is covered by
   * example tests in __tests__/work/missing-pull-request.test.ts.
   */
  recordMissingPullRequest(workId: string, number: number): boolean {
    return this.db.transaction((): boolean => {
      if (this.missingPullRequestRecorded(workId, number)) return false;
      const retired: string[] = [];
      for (const entry of this.listOutbox(workId)) {
        if (entry.status !== "pending") continue;
        const target = entry.payload as { number?: unknown } | null;
        if (target?.number !== number) continue;
        this.supersedeOutbox(entry.key);
        retired.push(entry.key);
      }
      this.writeEvent(workId, "pull-request-missing", { number, ...(retired.length > 0 ? { keys: retired } : {}) });
      return true;
    }).immediate();
  }

  /**
   * Whether the work's recorded pull request number is already known not to exist (rfcclub/anima#1261). Recording the
   * number again (`recordPullRequest`) re-opens it: the work has a pull request to watch again.
   */
  missingPullRequestRecorded(workId: string, number: number): boolean {
    // The latest event about this number decides: a later `pull-request` (the number recorded again) re-opens it, and
    // a `pull-request-missing` for another number says nothing about this one. Read from the work's own events, so a
    // restarted process reaches the same answer without asking GitHub.
    const row = this.db.query(
      `SELECT kind FROM work_events
        WHERE work_id = ? AND kind IN ('pull-request', 'pull-request-missing')
          AND json_extract(detail_json, '$.number') = ?
        ORDER BY seq DESC LIMIT 1`,
    ).get(workId, number) as { kind: string } | null;
    return row?.kind === "pull-request-missing";
  }

  recordPullRequest(workId: string, pr: { number: number; head: string; url: string }): void {
    const hadPullRequest = this.getWork(workId)?.prNumber === pr.number;
    this.db.run("UPDATE works SET pr_number = ?, pr_head = ?, pr_url = ?, updated_at = ? WHERE work_id = ?", [pr.number, pr.head, pr.url, this.stamp(), workId]);
    this.writeEvent(workId, "pull-request", { number: pr.number, head: pr.head });
    // The session that just ended published this pull request: its telemetry record says so. A missing record is not
    // an error — telemetry never affects a work transition.
    try {
      const latest = this.latestEndedSession(workId);
      if (latest) this.markSessionPullRequest(latest.sessionId, hadPullRequest ? "updated" : "opened");
    } catch {
      /* telemetry never fails a transition */
    }
  }

  setStartJob(workId: string, jobId: string): void {
    this.db.run("UPDATE works SET start_job_id = COALESCE(start_job_id, ?), updated_at = ? WHERE work_id = ?", [jobId, this.stamp(), workId]);
  }

  /**
   * Returns false when an operation with this key already exists and is done or pending. A `superseded` row is the one
   * exception: it was retired because the head it named moved on, and when that same head comes back the operation is
   * due again, so the row is re-armed for exactly the operation being enqueued (rfcclub/anima#646). Only that key is
   * revived, in the same statement, so a concurrent reader never sees a retired row as both closed and pending.
   */
  enqueueOutbox(entry: { key: string; workId: string; purpose: OutboxEntry["purpose"]; payload: unknown }): boolean {
    const r = this.db.run(
      `INSERT INTO work_outbox (key, work_id, purpose, payload_json, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)
       ON CONFLICT(key) DO UPDATE SET status = 'pending', payload_json = excluded.payload_json,
         attempts = 0, retry_at = 0, last_error = NULL, done_at = NULL
       WHERE work_outbox.status = 'superseded'`,
      [entry.key, entry.workId, entry.purpose, JSON.stringify(redact(entry.payload)), this.stamp()],
    );
    return r.changes > 0;
  }

  /** Commit a re-arm only if the evidence read before remote calls still describes the same blocked work. */
  rearmRevision(input: {
    workId: string; generation: number; number: number; head: string; blockedReason: string | null;
    eventSeq: number; outboxSnapshot: string; reviews: number[];
    operation?: { key: string; payload: unknown };
  }): boolean {
    return this.db.transaction(() => {
      const work = this.getWork(input.workId);
      if (!work || work.state !== "blocked" || work.generation !== input.generation ||
          work.prNumber !== input.number || work.prHead?.toLowerCase() !== input.head.toLowerCase() ||
          work.blockedReason !== input.blockedReason ||
          (this.listEvents(input.workId).at(-1)?.seq ?? 0) !== input.eventSeq ||
          JSON.stringify(this.listOutbox(input.workId)) !== input.outboxSnapshot) return false;
      if (input.operation && !this.enqueueOutbox({
        key: input.operation.key, workId: input.workId, purpose: "revise", payload: input.operation.payload,
      })) return false;
      this.setState(input.workId, "revising");
      this.writeEvent(input.workId, "re-armed", { head: input.head, reviews: input.reviews, previousReason: input.blockedReason });
      return true;
    }).immediate();
  }

  /**
   * Lift a per-work allowance block on a work whose pull request is still open (rfcclub/anima#776). The work goes back
   * to `in-review` once its tree passed the recovery checks, so the reconciler watches the pull request again and the
   * merge or a later review finishes it; no session is reserved here, so the agent's budget is untouched. Returns
   * false when the work, its block or its recorded head changed since the decision.
   */
  rearmOpenPullRequest(input: { workId: string; generation: number; blockedReason: string | null; eventSeq: number }): boolean {
    return this.db.transaction(() => {
      const work = this.getWork(input.workId);
      if (!work || work.state !== "blocked" || work.generation !== input.generation ||
          work.blockedReason !== input.blockedReason ||
          (this.listEvents(input.workId).at(-1)?.seq ?? 0) !== input.eventSeq) return false;
      this.setState(input.workId, "in-review");
      this.writeEvent(input.workId, "limit-block-lifted", { head: work.prHead, previousReason: input.blockedReason });
      return true;
    }).immediate();
  }

  /** Applies a reconciler observation only while the work and its revision evidence are still unchanged. */
  settleUnrunnableRevision(input: {
    workId: string; author: string; generation: number; number: number; head: string;
    eventSeq: number; outboxSnapshot: string; jobIds: string[]; next: "blocked" | "in-review";
  }): boolean {
    return this.db.transaction(() => {
      const work = this.getWork(input.workId);
      if (!work || work.state !== "revising" || work.author !== input.author || work.generation !== input.generation ||
          work.prNumber !== input.number || work.prHead?.toLowerCase() !== input.head.toLowerCase() ||
          (this.listEvents(input.workId).at(-1)?.seq ?? 0) !== input.eventSeq ||
          JSON.stringify(this.listOutbox(input.workId)) !== input.outboxSnapshot) return false;
      for (const session of this.listSessions(input.workId)) {
        if (session.endedAt === null) return false;
        if (!input.jobIds.includes(session.jobId)) continue;
        const stop = this.getStop(session.sessionId);
        if (session.endedUnknown || !stop?.trusted || stop.interrupted || stop.cessation !== "proven") return false;
      }
      this.setState(input.workId, input.next,
        input.next === "blocked" ? REVISION_UNRUNNABLE_BLOCK_REASON : undefined);
      return true;
    }).immediate();
  }

  /** Atomically parks a stalled revising work if state, generation, head, events, and open sessions are still clean. */
  parkStalledRevision(input: {
    workId: string; author: string; generation: number; head: string;
    jobId: string | null; elapsedMs: number; eventSeq: number;
  }): boolean {
    return this.db.transaction(() => {
      const work = this.getWork(input.workId);
      if (!work || work.state !== "revising" || work.author !== input.author || work.generation !== input.generation ||
          (work.prHead ?? "").toLowerCase() !== input.head.toLowerCase() ||
          (this.listEvents(input.workId).at(-1)?.seq ?? 0) !== input.eventSeq) return false;
      if (this.listSessions(input.workId).some((session) => session.endedAt === null)) return false;
      this.setState(input.workId, "blocked", REVISE_STALLED_REASON);
      this.writeEvent(input.workId, "revise-stalled", {
        jobId: input.jobId, head: input.head, elapsedMs: input.elapsedMs,
      });
      return true;
    }).immediate();
  }

  /**
   * Atomically closes a proven-abandoned running revision session as endedUnknown and parks the work as stalled.
   * Caller must hold the work lock and have verified that Mesh holds no active claim on the session's job.
   */
  parkAbandonedRunningRevision(input: {
    workId: string; author: string; generation: number; head: string;
    sessionId: string; jobId: string; elapsedMs: number; eventSeq: number;
  }): boolean {
    return this.db.transaction(() => {
      const work = this.getWork(input.workId);
      if (!work || work.state !== "running" || work.author !== input.author || work.generation !== input.generation ||
          (work.prHead ?? "").toLowerCase() !== input.head.toLowerCase() ||
          (this.listEvents(input.workId).at(-1)?.seq ?? 0) !== input.eventSeq) return false;
      const open = this.listSessions(input.workId).filter((session) => session.endedAt === null);
      if (open.length !== 1 || open[0]!.sessionId !== input.sessionId || open[0]!.jobId !== input.jobId) return false;
      const session = open[0]!;
      const elapsed = this.now() - Date.parse(session.startedAt);
      const chargedMs = session.deadlineMs + (elapsed > session.deadlineMs ? session.graceMs : 0);
      this.db.run(
        "UPDATE work_sessions SET ended_at = ?, stop_cause = 'unknown', iterations = ?, exec_ms = ?, ended_unknown = 1 WHERE session_id = ? AND ended_at IS NULL",
        [this.stamp(), work.caps.maxIterationsPerSession, chargedMs, session.sessionId],
      );
      this.charge(work.workId, work.caps.maxIterationsPerSession, chargedMs);
      this.writeEvent(work.workId, "session-recovered", {
        no: session.no, chargedMs, outcome: "unknown", abandonedRunning: true,
      });
      this.setState(work.workId, "blocked", REVISE_STALLED_REASON);
      this.writeEvent(work.workId, "revise-stalled", {
        jobId: input.jobId, head: input.head, sessionId: input.sessionId, elapsedMs: input.elapsedMs, abandonedRunning: true,
      });
      return true;
    }).immediate();
  }

  /** Atomically transitions a stalled-blocked work back to revising and records dispatch only if unchanged during enqueue. */
  admitStalledRevisionRetry(input: {
    workId: string; generation: number; number: number; head: string;
    stalledSeq: number; jobId: string; outboxKey: string;
  }): boolean {
    return this.db.transaction(() => {
      const work = this.getWork(input.workId);
      if (!work || work.state !== "blocked" || work.blockedReason !== REVISE_STALLED_REASON ||
          work.generation !== input.generation || work.prNumber !== input.number ||
          (work.prHead ?? "").toLowerCase() !== input.head.toLowerCase()) return false;
      const events = this.listEvents(input.workId);
      const stalled = events.filter((event) => event.kind === "revise-stalled").at(-1);
      if (!stalled || stalled.seq !== input.stalledSeq) return false;
      const stalledHead = typeof (stalled.detail as { head?: unknown } | null)?.head === "string"
        ? (stalled.detail as { head: string }).head : "";
      if (!stalledHead || stalledHead.toLowerCase() !== input.head.toLowerCase()) return false;
      if (events.some((event) => event.kind === "session-reserved" && event.seq > stalled.seq)) return false;
      this.setState(input.workId, "revising");
      this.writeEvent(input.workId, "revise-dispatched", {
        jobId: input.jobId, head: input.head, number: input.number, outboxKey: input.outboxKey,
      });
      return true;
    }).immediate();
  }

  /** Idempotently records a late claim or Mesh report on a stalled-parked work without altering its blocked state. */
  recordLateReviseReport(input: {
    workId: string; generation: number; jobId: string; head: string; jobState: string; outcome?: string;
  }): boolean {
    return this.db.transaction(() => {
      const work = this.getWork(input.workId);
      if (!work || work.state !== "blocked" || work.blockedReason !== REVISE_STALLED_REASON ||
          work.generation !== input.generation ||
          (work.prHead ?? "").toLowerCase() !== input.head.toLowerCase()) return false;
      const events = this.listEvents(input.workId);
      const stalled = events.filter((event) => event.kind === "revise-stalled").at(-1);
      if (!stalled) return false;
      const stalledHead = typeof (stalled.detail as { head?: unknown } | null)?.head === "string"
        ? (stalled.detail as { head: string }).head : "";
      if (!stalledHead || stalledHead.toLowerCase() !== input.head.toLowerCase()) return false;
      const isLateClaim = input.jobState === "late-claim";
      if (events.some((event) => {
        if (event.kind !== "revise-late-report" || event.seq <= stalled.seq) return false;
        const detail = event.detail as { jobId?: unknown; jobState?: unknown } | null;
        return detail?.jobId === input.jobId && (detail?.jobState === "late-claim") === isLateClaim;
      })) return false;
      this.writeEvent(input.workId, "revise-late-report", {
        jobId: input.jobId, head: input.head, jobState: input.jobState,
        ...(input.outcome ? { outcome: input.outcome } : {}),
      });
      return true;
    }).immediate();
  }

  /**
   * Replace a still-pending operation's payload (rfcclub/anima#736). The review job's chosen reviewers are written
   * here before the enqueue is attempted, so a retry sends the same eligible list the queue may already hold.
   * Returns false when the entry is gone or already done: an operation that crossed the boundary is never rewritten.
   */
  setOutboxPayload(key: string, payload: unknown): boolean {
    const r = this.db.run(
      "UPDATE work_outbox SET payload_json = ? WHERE key = ? AND status = 'pending'",
      [JSON.stringify(redact(payload)), key],
    );
    return r.changes > 0;
  }

  dueOutbox(nowMs: number): OutboxEntry[] {
    return (this.db.query("SELECT * FROM work_outbox WHERE status = 'pending' AND retry_at <= ? ORDER BY created_at, rowid").all(nowMs) as Row[]).map(toOutbox);
  }

  listOutbox(workId: string): OutboxEntry[] {
    return (this.db.query("SELECT * FROM work_outbox WHERE work_id = ? ORDER BY created_at, rowid").all(workId) as Row[]).map(toOutbox);
  }

  completeOutbox(key: string): void {
    this.db.run("UPDATE work_outbox SET status = 'done', done_at = ?, last_error = NULL WHERE key = ?", [this.stamp(), key]);
  }

  /** Close an operation that was never sent and never will be, because the head it named moved on (rfcclub/anima#646). */
  supersedeOutbox(key: string): void {
    this.db.run("UPDATE work_outbox SET status = 'superseded', done_at = ?, last_error = NULL WHERE key = ? AND status = 'pending'", [this.stamp(), key]);
  }

  /**
   * Re-queues a completed outbox row whose operation ended without reaching Mesh (rfcclub/anima#762 review): a row
   * completed on an earlier silent early return, or one whose enqueue returned before its event was written, is not a
   * queued operation the work can wait for. Re-queued once, so a row that keeps ending there is left to a person.
   */
  reopenOutbox(key: string): boolean {
    const r = this.db.run(
      "UPDATE work_outbox SET status = 'pending', done_at = NULL, retry_at = 0, attempts = attempts + 1, last_error = ? " +
      "WHERE key = ? AND status = 'done' AND attempts = 0",
      ["re-queued: completed without a dispatch", key],
    );
    return r.changes > 0;
  }

  retryOutbox(key: string, retryAtMs: number, error: string): void {
    this.db.run("UPDATE work_outbox SET attempts = attempts + 1, retry_at = ?, last_error = ? WHERE key = ? AND status = 'pending'", [retryAtMs, error.slice(0, 300), key]);
  }

  // ---- progress observation ----------------------------------------------------

  /** Compare fingerprints only for the current owner; this history is advisory, not a lease fence. */
  observeProgress(input: ProgressObservation): { classification: ProgressClassification; streak: number } {
    return this.db.transaction(() => {
      const work = this.getWork(input.workId);
      const session = this.getSession(input.sessionId);
      if (input.signal.aborted || !work || work.state !== "running" || work.generation !== input.generation ||
          !session || session.workId !== input.workId || session.endedAt !== null || session.generation !== input.generation) {
        return { classification: "stale" as const, streak: 0 };
      }
      if (session.claimId !== input.claimId) return { classification: "duplicate_worker" as const, streak: 0 };
      if (!input.resultHash || !input.stateHash) {
        this.db.run(
          "UPDATE work_progress_observations SET result_hash = NULL, state_hash = NULL, streak = 0 WHERE work_id = ? AND call_hash = ?",
          [input.workId, input.callHash],
        );
        return { classification: "unknown" as const, streak: 0 };
      }
      const prior = this.db.query(
        "SELECT result_hash, state_hash, streak FROM work_progress_observations WHERE work_id = ? AND call_hash = ?",
      ).get(input.workId, input.callHash) as { result_hash: string | null; state_hash: string | null; streak: number } | null;
      const known = prior !== null && prior.result_hash !== null && prior.state_hash !== null;
      const same = known && prior.result_hash === input.resultHash && prior.state_hash === input.stateHash;
      const streak = same ? Math.min(prior.streak + 1, 1_000_000) : 0;
      this.db.run(
        `INSERT INTO work_progress_observations (work_id, call_hash, result_hash, state_hash, streak)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (work_id, call_hash) DO UPDATE SET result_hash = excluded.result_hash,
           state_hash = excluded.state_hash, streak = excluded.streak`,
        [input.workId, input.callHash, input.resultHash, input.stateHash, streak],
      );
      return { classification: known ? (same ? "unchanged" as const : "changed" as const) : "first" as const, streak };
    }).immediate();
  }

  // ---- domain progress ---------------------------------------------------------

  /** The host calls this before aborting a session whose lease is lost or uncertain. */
  revokeDomainLease(sessionId: string, leaseId: string, generation: number): void {
    const session = this.getSession(sessionId);
    if (!session || session.claimId !== leaseId || session.generation !== generation) {
      throw new Error("domain progress lease does not match its session");
    }
    // Keep the validated session fenced on this connection even if the database write fails.
    this.revokedDomainSessions.add(sessionId);
    this.db.run(
      "INSERT OR IGNORE INTO work_domain_revoked_leases (session_id, lease_id, generation) VALUES (?, ?, ?)",
      [sessionId, leaseId, generation],
    );
  }

  private domainWrite<T>(owner: DomainProgressOwner, write: () => T): T {
    return this.db.transaction(() => {
      if (!(owner.signal instanceof AbortSignal) || owner.signal.aborted) throw new Error("domain progress lease is not held");
      if (this.revokedDomainSessions.has(owner.sessionId) ||
          this.db.query("SELECT 1 FROM work_domain_revoked_leases WHERE session_id = ?").get(owner.sessionId)) {
        throw new Error("domain progress lease is revoked");
      }
      if (this.domainSessions.get(owner.signal) !== owner.sessionId) {
        throw new Error("domain progress lease is not bound to this store and signal");
      }
      const work = this.getWork(owner.workId);
      const session = this.getSession(owner.sessionId);
      if (!work || work.state !== "running" || work.generation !== owner.generation ||
          !session || session.workId !== owner.workId || session.endedAt !== null ||
          session.claimId !== owner.leaseId || session.generation !== owner.generation) {
        throw new Error("domain progress owner is stale");
      }
      return write();
    }).immediate();
  }

  createDomainItem(owner: DomainProgressOwner, itemId: string): DomainProgressItem {
    if (typeof itemId !== "string" || !DOMAIN_ITEM_ID.test(itemId)) throw new TypeError("invalid domain item id");
    return this.domainWrite(owner, () => {
      const existing = this.getDomainItem(owner.workId, itemId);
      if (existing) {
        if (existing.owner.sessionId !== owner.sessionId || existing.owner.leaseId !== owner.leaseId ||
            existing.owner.generation !== owner.generation) throw new Error("domain item is claimed by another session");
        return existing;
      }
      this.db.run(
        `INSERT INTO work_domain_items (work_id, item_id, session_id, lease_id, generation, status, evidence_json, result_json)
         VALUES (?, ?, ?, ?, ?, 'not_started', '[]', NULL)`,
        [owner.workId, itemId, owner.sessionId, owner.leaseId, owner.generation],
      );
      return this.getDomainItem(owner.workId, itemId)!;
    });
  }

  claimDomainItem(owner: DomainProgressOwner, itemId: string): DomainProgressItem {
    return this.domainWrite(owner, () => {
      const item = this.getDomainItem(owner.workId, itemId);
      if (!item) throw new Error("domain item does not exist");
      if (item.owner.sessionId !== owner.sessionId || item.owner.leaseId !== owner.leaseId ||
          item.owner.generation !== owner.generation) {
        this.db.run(
          "UPDATE work_domain_items SET session_id = ?, lease_id = ?, generation = ?, revision = revision + 1 WHERE work_id = ? AND item_id = ?",
          [owner.sessionId, owner.leaseId, owner.generation, owner.workId, itemId],
        );
      }
      return this.getDomainItem(owner.workId, itemId)!;
    });
  }

  updateDomainItem(owner: DomainProgressOwner, itemId: string, update: DomainProgressUpdate): DomainProgressItem {
    return this.domainWrite(owner, () => {
      const item = this.getDomainItem(owner.workId, itemId);
      if (!item) throw new Error("domain item does not exist");
      if (item.owner.sessionId !== owner.sessionId || item.owner.leaseId !== owner.leaseId ||
          item.owner.generation !== owner.generation) throw new Error("domain item is claimed by another session");
      const valid = validateDomainUpdate(update);
      const same = item.status === valid.status && JSON.stringify(item.evidence) === valid.evidence &&
        (item.result === null ? null : JSON.stringify(item.result)) === valid.result;
      if (update.expectedRevision !== item.revision &&
          !(same && update.expectedRevision === item.revision - 1)) {
        throw new Error("domain item revision does not match");
      }
      if (!same) {
        this.db.run(
          `UPDATE work_domain_items SET status = ?, evidence_json = ?, result_json = ?, revision = revision + 1
           WHERE work_id = ? AND item_id = ?`,
          [valid.status, valid.evidence, valid.result, owner.workId, itemId],
        );
      }
      return this.getDomainItem(owner.workId, itemId)!;
    });
  }

  getDomainItem(workId: string, itemId: string): DomainProgressItem | null {
    const row = this.db.query("SELECT * FROM work_domain_items WHERE work_id = ? AND item_id = ?").get(workId, itemId) as Row | null;
    return row ? toDomainItem(row) : null;
  }

  listDomainItems(workId: string): DomainProgressItem[] {
    return (this.db.query("SELECT * FROM work_domain_items WHERE work_id = ? ORDER BY item_id").all(workId) as Row[]).map(toDomainItem);
  }

  // ---- step markers ------------------------------------------------------------

  beginStep(step: {
    workId: string; sessionId: string; seq: number; kind: StepKind;
    toolName?: string; workSessionId?: string;
  }): string {
    const stepId = id("p");
    const insert = () => this.db.run(
      "INSERT INTO work_steps (step_id, work_id, session_id, seq, kind, outcome, started_at) VALUES (?, ?, ?, ?, ?, 'in-progress', ?)",
      [stepId, step.workId, step.sessionId, step.seq, step.kind, this.stamp()],
    );
    if (step.kind === "tool") {
      // Never persist a provider-supplied tool name unless it is one of the host's known tools.
      const tool = step.toolName !== undefined && KNOWN_TOOLS.has(step.toolName) ? step.toolName : "unknown";
      this.db.transaction(() => {
        insert();
        this.writeEvent(step.workId, "tool-started", {
          stepId, conversationSessionId: step.sessionId, workSessionId: step.workSessionId ?? null,
          iteration: step.seq, tool,
        });
      })();
    } else {
      insert();
    }
    return stepId;
  }

  /**
   * Records the result of one tool call (rfcclub/anima#883): its outcome and duration, never its arguments or output.
   * A session whose calls keep returning nothing is then visible from the work store alone.
   */
  recordToolResult(input: {
    workId: string; toolName: string; outcome: "ok" | "error" | "empty"; durationMs: number;
    stepId?: string; conversationSessionId?: string; workSessionId?: string;
  }): void {
    const tool = KNOWN_TOOLS.has(input.toolName) ? input.toolName : "unknown";
    this.writeEvent(input.workId, "tool-result", {
      stepId: input.stepId ?? null, conversationSessionId: input.conversationSessionId ?? null,
      workSessionId: input.workSessionId ?? null,
      tool, outcome: input.outcome, durationMs: Math.max(0, Math.round(input.durationMs)),
    });
  }

  /** `completed` closes the step for good; `unknown` keeps it open until `resolveSteps`. A finished step never reopens. */
  endStep(stepId: string, outcome: "completed" | "unknown"): void {
    this.db.run(
      "UPDATE work_steps SET outcome = ?, ended_at = ? WHERE step_id = ? AND outcome IN ('in-progress', 'unknown')",
      [outcome, this.stamp(), stepId],
    );
  }

  /** Steps still open (in progress or ended unknown), oldest first. */
  openSteps(workId: string): StepRecord[] {
    return (this.db
      .query("SELECT * FROM work_steps WHERE work_id = ? AND outcome IN ('in-progress', 'unknown') ORDER BY started_at, rowid")
      .all(workId) as Row[]).map((r) => ({
      id: r.step_id as string, workId: r.work_id as string, sessionId: r.session_id as string,
      seq: r.seq as number, kind: r.kind as StepKind, outcome: r.outcome as StepOutcome,
    }));
  }

  /** Marks steps as checked against the workspace and GitHub. Called only after reconciliation. */
  resolveSteps(stepIds: string[]): void {
    for (const stepId of stepIds) {
      this.db.run("UPDATE work_steps SET outcome = 'verified', ended_at = COALESCE(ended_at, ?) WHERE step_id = ? AND outcome IN ('in-progress', 'unknown')", [this.stamp(), stepId]);
    }
  }

  // ---- provided lane (anima #741) -----------------------------------------------

  /** How many provided sessions a work has had. Provided sessions never spend the in-process counters. */
  providedSessionsUsed(workId: string): number {
    const row = this.db.query(
      "SELECT COUNT(*) AS n FROM work_sessions WHERE work_id = ? AND adapter = 'provided'",
    ).get(workId) as { n: number };
    return row.n;
  }

  /**
   * Whether the work has a provided session that is still open (anima #741). A checkpoint returns the work to
   * `checkpointed`, which is reservable, so the state alone does not say the work is free: this does.
   */
  openProvidedSession(workId: string): boolean {
    const row = this.db.query(
      "SELECT COUNT(*) AS n FROM work_sessions WHERE work_id = ? AND adapter = 'provided' AND ended_at IS NULL",
    ).get(workId) as { n: number };
    return row.n > 0;
  }

  /**
   * Reserves a provided session: it is fenced by the claim and the work's current generation, counted against the
   * provided caps only (`maxSessionsPerWork`), and never against the work's session or wall allowance. A work
   * without a lane value is an `anima` work and refuses a provided session.
   */
  reserveProvidedSession(
    workId: string, claim: { jobId: string; claimId: string },
    caps: { maxSessionsPerWork: number; maxSilentMs: number },
  ): ReserveResult {
    return this.db.transaction((): ReserveResult => {
      const w = this.getWork(workId);
      if (!w) return { ok: false, reason: "no-work" };
      if (w.lane !== "provided") return { ok: false, reason: "state" };
      if (!RESERVABLE.has(w.state)) return { ok: false, reason: "state" };
      // A provided session that is still open owns the work. A checkpoint returns the work to `checkpointed`, which is
      // reservable, so the state alone would let a second claimer start a parallel provided session on the same work;
      // recovery closes the row it ended, and this check fences any open one either way (anima #741).
      if (this.openProvidedSession(workId)) return { ok: false, reason: "state" };
      const used = this.providedSessionsUsed(workId);
      if (used >= caps.maxSessionsPerWork) {
        this.blockIfOpen(workId, `provided sessions exhausted (${used} of ${caps.maxSessionsPerWork} used)`);
        return { ok: false, reason: "sessions" };
      }
      const no = used + 1;
      const sessionId = id("s");
      this.db.run(
        `INSERT INTO work_sessions (session_id, work_id, no, job_id, claim_id, generation, deadline_ms, started_at, adapter, grace_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'provided', 0)`,
        [sessionId, workId, no, claim.jobId, claim.claimId, w.generation + 1, caps.maxSilentMs, this.stamp()],
      );
      this.db.run(
        "UPDATE works SET generation = ?, state = 'running', blocked_reason = NULL, updated_at = ? WHERE work_id = ?",
        [w.generation + 1, this.stamp(), workId],
      );
      this.writeEvent(workId, "session-reserved", { no, jobId: claim.jobId, claimId: claim.claimId, lane: "provided", maxSilentMs: caps.maxSilentMs });
      return { ok: true, session: this.mustSession(sessionId), maxIterations: w.caps.maxIterationsPerSession, deadlineMs: caps.maxSilentMs };
    })();
  }

  /**
   * Records one checkpoint of a provided session (anima #741): the pushed head and the handoff note, as an event
   * and as the session's latest checkpoint. It is fenced by the session's claim generation, so a session that lost
   * the work cannot record one. Returns the stored checkpoint, or null when the fence refused it.
   */
  recordCheckpoint(input: { workId: string; sessionId: string; generation: number; head: string; note: string }): WorkCheckpoint | null {
    return this.db.transaction((): WorkCheckpoint | null => {
      const work = this.getWork(input.workId);
      const session = this.getSession(input.sessionId);
      if (!work || !session || session.workId !== work.workId || session.endedAt !== null) return null;
      if (work.generation !== input.generation || session.generation !== input.generation) return null;
      if (!/^[0-9a-f]{40,64}$/i.test(input.head)) return null;
      const note = input.note.trim();
      if (note.length === 0 || note.length > HANDOFF_MAX_CHARS) return null;
      const seq = (this.db.query(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM work_checkpoints WHERE work_id = ? AND session_id = ?",
      ).get(input.workId, input.sessionId) as { next: number }).next;
      const at = this.stamp();
      this.db.run(
        "INSERT INTO work_checkpoints (work_id, session_id, seq, head, note, at) VALUES (?, ?, ?, ?, ?, ?)",
        [input.workId, input.sessionId, seq, input.head.toLowerCase(), note, at],
      );
      this.db.run("UPDATE work_sessions SET handoff_note = ? WHERE session_id = ?", [note, input.sessionId]);
      this.db.run("UPDATE works SET state = 'checkpointed', updated_at = ? WHERE work_id = ?", [at, input.workId]);
      this.writeEvent(input.workId, "provided-checkpoint", { sessionId: input.sessionId, seq, head: input.head.toLowerCase(), note });
      return { workId: input.workId, sessionId: input.sessionId, seq, head: input.head.toLowerCase(), note, at };
    })();
  }

  /**
   * The work's newest checkpoint, whichever session recorded it (anima #741). `seq` counts within one session (the
   * primary key is work, session, seq), so ordering by it alone compares a later session's first checkpoint against
   * an earlier session's second one and returns the stale head and note. The work-wide order is the row's insertion
   * order (`rowid`): rows are never deleted, only an open session may record, and a session is closed before the next
   * one is reserved, so it orders every checkpoint of the work as it was taken and cannot be skewed by the clock.
   */
  lastCheckpoint(workId: string): WorkCheckpoint | null {
    const r = this.db.query(
      "SELECT * FROM work_checkpoints WHERE work_id = ? ORDER BY rowid DESC LIMIT 1",
    ).get(workId) as Row | null;
    return r ? toCheckpoint(r) : null;
  }

  /** Every checkpoint of the work in the order its sessions recorded them (the same work-wide order as the last one). */
  listCheckpoints(workId: string): WorkCheckpoint[] {
    return (this.db.query("SELECT * FROM work_checkpoints WHERE work_id = ? ORDER BY rowid").all(workId) as Row[])
      .map(toCheckpoint);
  }

  // ---- events ------------------------------------------------------------------

  /** The sequence the next event for any work will get; inside a transaction, the one this recovery will use. */
  nextEventSeq(): number {
    const row = this.db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM work_events").get() as { next: number };
    return row.next;
  }

  appendEvent(workId: string, kind: string, detail: unknown = {}): void {
    this.writeEvent(workId, kind, detail);
  }

  private writeEvent(workId: string, kind: string, detail: unknown): void {
    this.db.run("INSERT INTO work_events (work_id, at, kind, detail_json) VALUES (?, ?, ?, ?)", [
      workId, this.stamp(), kind, JSON.stringify(redact(detail)),
    ]);
  }

  /** Events of `kind` for a work recorded after the latest event of `resetKind` (or all of them when there is none). */
  countEventsSince(workId: string, kind: string, resetKind: string): number {
    const row = this.db.query(
      `SELECT COUNT(*) AS n FROM work_events WHERE work_id = ? AND kind = ?
         AND seq > COALESCE((SELECT MAX(seq) FROM work_events WHERE work_id = ? AND kind = ?), 0)`,
    ).get(workId, kind, workId, resetKind) as { n: number };
    return row.n;
  }

  // ---- re-review notices (rfcclub/anima#730) -----------------------------------

  /**
   * Records one notice before it is sent, as pending. False when that exact notice was already recorded, so nothing
   * is inserted twice; whether it still has to be sent is `rereviewNoticePending`.
   */
  recordRereviewNotice(input: { repo: string; number: number; head: string; kind: RereviewNoticeKind; login: string }): boolean {
    const key = rereviewNoticeKey(input);
    const r = this.db.run(
      "INSERT OR IGNORE INTO rereview_notices (notice_key, repo, number, head, login, kind, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [key, input.repo.toLowerCase(), input.number, input.head.toLowerCase(), input.login.toLowerCase(), input.kind, this.now()],
    );
    return r.changes > 0;
  }

  /** Everyone this pull request was ever given to, oldest first. */
  prReviewers(repo: string, number: number): PrReviewerRecord[] {
    const rows = this.db.query(
      `SELECT mesh_id, replaced, covered_head, offered_head, held_cr, asked_head, waiting_since
         FROM pr_reviewers WHERE repo = ? AND number = ? ORDER BY assigned_at, rowid`,
    ).all(repo.toLowerCase(), number) as Array<{
      mesh_id: string; replaced: number; covered_head: string | null; offered_head: string | null;
      held_cr: number; asked_head: string | null; waiting_since: number | null;
    }>;
    return rows.map((row) => ({
      meshId: row.mesh_id, replaced: row.replaced === 1, coveredHead: row.covered_head, offeredHead: row.offered_head,
      heldCr: row.held_cr === 1, askedHead: row.asked_head, waitingSince: row.waiting_since,
    }));
  }

  addPrReviewer(repo: string, number: number, meshId: string, offeredHead: string | null = null): void {
    this.db.run(
      "INSERT OR IGNORE INTO pr_reviewers (repo, number, mesh_id, assigned_at, offered_head) VALUES (?, ?, ?, ?, ?)",
      [repo.toLowerCase(), number, meshId, this.now(), offeredHead],
    );
  }

  /** Someone else was asked in this reviewer's place for this head; `replaced` also drops them from later heads. */
  coverPrReviewer(repo: string, number: number, meshId: string, head: string, replaced: boolean): void {
    this.db.run(
      "UPDATE pr_reviewers SET covered_head = ?, replaced = MAX(replaced, ?) WHERE repo = ? AND number = ? AND mesh_id = ?",
      [head, replaced ? 1 : 0, repo.toLowerCase(), number, meshId],
    );
  }

  /** What the queue learns about one reviewer of one pull request; an omitted field is left as it was. */
  markPrReviewer(repo: string, number: number, meshId: string, mark: { heldCr?: boolean; askedHead?: string; waitingSince?: number }): void {
    this.db.run(
      `UPDATE pr_reviewers SET held_cr = COALESCE(?, held_cr), asked_head = COALESCE(?, asked_head),
         waiting_since = COALESCE(?, waiting_since) WHERE repo = ? AND number = ? AND mesh_id = ?`,
      [mark.heldCr === undefined ? null : mark.heldCr ? 1 : 0, mark.askedHead ?? null, mark.waitingSince ?? null,
        repo.toLowerCase(), number, meshId],
    );
  }

  reviewQueue(): Record<string, number> {
    const rows = this.db.query("SELECT mesh_id, position FROM pr_review_queue").all() as Array<{ mesh_id: string; position: number }>;
    return Object.fromEntries(rows.map((row) => [row.mesh_id, row.position]));
  }

  moveReviewerToBack(meshId: string): void {
    this.db.run(
      `INSERT INTO pr_review_queue (mesh_id, position) VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM pr_review_queue))
         ON CONFLICT(mesh_id) DO UPDATE SET position = excluded.position`,
      [meshId],
    );
  }

  /** When this head was first put to a reviewer; records it on the first call. */
  prHeadFirstAsked(repo: string, number: number, head: string): number {
    const key = [repo.toLowerCase(), number, head.toLowerCase()];
    this.db.run("INSERT OR IGNORE INTO pr_review_heads (repo, number, head, first_asked_at) VALUES (?, ?, ?, ?)", [...key, this.now()]);
    const row = this.db.query("SELECT first_asked_at FROM pr_review_heads WHERE repo = ? AND number = ? AND head = ?")
      .get(...key) as { first_asked_at: number };
    return row.first_asked_at;
  }

  /** True once the mesh took this notice, so it is never sent again. */
  rereviewNoticeSent(input: { repo: string; number: number; head: string; kind: RereviewNoticeKind; login: string }): boolean {
    return this.db.query("SELECT 1 FROM rereview_notices WHERE notice_key = ? AND delivered_at IS NOT NULL")
      .get(rereviewNoticeKey(input)) !== null;
  }

  /** True when this notice was recorded and never delivered: the next tick sends it again, with the same message ID. */
  rereviewNoticePending(input: { repo: string; number: number; head: string; kind: RereviewNoticeKind; login: string }): boolean {
    return this.db.query("SELECT 1 FROM rereview_notices WHERE notice_key = ? AND delivered_at IS NULL")
      .get(rereviewNoticeKey(input)) !== null;
  }

  /** The notice was accepted by the mesh; it will not be sent again. */
  markRereviewNoticeSent(input: { repo: string; number: number; head: string; kind: RereviewNoticeKind; login: string }): void {
    this.db.run("UPDATE rereview_notices SET delivered_at = ? WHERE notice_key = ? AND delivered_at IS NULL", [this.now(), rereviewNoticeKey(input)]);
  }

  /**
   * The login a pending offer notice for this head was recorded for. A failed send is retried to the same reviewer
   * with the same message ID instead of moving the offer to somebody else (rfcclub/anima#730).
   */
  rereviewPendingOffer(input: { repo: string; number: number; head: string }): string | null {
    const row = this.db.query(
      "SELECT login FROM rereview_notices WHERE repo = ? AND number = ? AND head = ? AND kind = 'offer' AND delivered_at IS NULL",
    ).get(input.repo.toLowerCase(), input.number, input.head.toLowerCase()) as { login: string } | null;
    return row?.login ?? null;
  }

  /** The logins a notice of one of these kinds already reached for this head; the escalation never asks them again. */
  rereviewNoticeLogins(input: { repo: string; number: number; head: string; kinds: RereviewNoticeKind[] }): string[] {
    if (input.kinds.length === 0) return [];
    const marks = input.kinds.map(() => "?").join(", ");
    return (this.db.query(
      `SELECT login FROM rereview_notices WHERE repo = ? AND number = ? AND head = ? AND kind IN (${marks})`,
    ).all(input.repo.toLowerCase(), input.number, input.head.toLowerCase(), ...input.kinds) as Array<{ login: string }>)
      .map((row) => row.login);
  }

  /** One row per review job handed to the mesh, so a later tick can tell whether a reviewer claimed it. */
  recordRereviewJob(input: {
    jobId: string; repo: string; number: number; head: string; authorMeshId?: string | null; authorLogin?: string | null;
  }): void {
    this.db.run(
      "INSERT OR IGNORE INTO rereview_jobs (job_id, repo, number, head, enqueued_at, author_mesh_id, author_login) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        input.jobId, input.repo.toLowerCase(), input.number, input.head.toLowerCase(), this.now(),
        input.authorMeshId ?? null, input.authorLogin ?? null,
      ],
    );
  }

  /** Review jobs whose claim is still worth checking, oldest first. */
  dueRereviewJobs(): RereviewJobRecord[] {
    return (this.db.query("SELECT * FROM rereview_jobs WHERE finished = 0 ORDER BY enqueued_at, rowid").all() as Row[])
      .map((row) => ({
        jobId: row.job_id as string,
        repo: row.repo as string,
        number: row.number as number,
        head: row.head as string,
        enqueuedAt: row.enqueued_at as number,
        offeredAt: (row.offered_at as number | null) ?? null,
        noAlternate: (row.no_alternate as number) === 1,
        authorMeshId: (row.author_mesh_id as string | null) ?? null,
        authorLogin: (row.author_login as string | null) ?? null,
      }));
  }

  /** Marks the moment a job was offered to one other reviewer; the offer itself was recorded before it was sent. */
  markRereviewJobOffered(jobId: string): void {
    this.db.run("UPDATE rereview_jobs SET offered_at = ? WHERE job_id = ? AND finished = 0", [this.now(), jobId]);
  }

  /**
   * The reviewer pool had nobody left to offer the job to. The job is not finished: the second deadline still runs
   * from this moment and the owner is told once it passes (rfcclub/anima#730).
   */
  markRereviewJobNoAlternate(jobId: string): void {
    this.db.run("UPDATE rereview_jobs SET offered_at = ?, no_alternate = 1 WHERE job_id = ? AND finished = 0", [this.now(), jobId]);
  }

  /** The escalation for this job is over: claimed, told to the owner, or unreadable. */
  finishRereviewJob(jobId: string): void {
    this.db.run("UPDATE rereview_jobs SET finished = 1 WHERE job_id = ?", [jobId]);
  }

  // ---- lane events (rfcclub/anima#801) -----------------------------------------

  /**
   * A lane-level record that belongs to no single work: the lane was idle with no work holding a slot and no approved
   * issue waiting. Recorded so a second poll in the same idle period writes nothing.
   */
  appendLaneEvent(kind: string, detail: unknown = {}): void {
    this.db.run("INSERT INTO lane_events (at, kind, detail_json) VALUES (?, ?, ?)", [this.stamp(), kind, JSON.stringify(redact(detail))]);
  }

  listLaneEvents(): LaneEvent[] {
    return (this.db.query("SELECT * FROM lane_events ORDER BY seq").all() as Row[]).map((r) => ({
      seq: r.seq as number, at: r.at as string, kind: r.kind as string, detail: JSON.parse(r.detail_json as string),
    }));
  }

  latestLaneEvent(): LaneEvent | null {
    return this.listLaneEvents().at(-1) ?? null;
  }

  /** The newest event of one kind for a work, read as a single row (rfcclub/anima#803). */
  latestEventOfKind(workId: string, kind: string): WorkEvent | null {
    const r = this.db.query("SELECT * FROM work_events WHERE work_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1")
      .get(workId, kind) as Row | null;
    if (!r) return null;
    return { seq: r.seq as number, workId: r.work_id as string, at: r.at as string, kind: r.kind as string,
      detail: JSON.parse(r.detail_json as string) };
  }

  listEvents(workId: string): WorkEvent[] {
    return (this.db.query("SELECT * FROM work_events WHERE work_id = ? ORDER BY seq").all(workId) as Row[]).map((r) => ({
      seq: r.seq as number,
      workId: r.work_id as string,
      at: r.at as string,
      kind: r.kind as string,
      detail: JSON.parse(r.detail_json as string),
    }));
  }

  // ---- telemetry (rfcclub/anima#715) --------------------------------------------

  /**
   * Writes a session's telemetry once; a repeat is ignored. Returns false when the write failed: telemetry never
   * throws into a session, so a caller logs the failure and the session result is unchanged.
   */
  recordSessionTelemetry(record: SessionTelemetry): boolean {
    try {
      this.db.run(
        `INSERT OR IGNORE INTO work_session_telemetry
           (session_id, work_id, no, author, adapter, model, kind, at, wall_ms, model_ms, model_calls,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, iterations, stop_cause,
            commits, files_changed, tests_run, tests_passed, opened_pr, updated_pr)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          record.sessionId, record.workId, record.no, record.author, record.adapter, record.model, record.kind, record.at,
          record.wallMs, record.modelMs, record.modelCalls, record.inputTokens, record.outputTokens,
          record.cacheReadTokens, record.cacheWriteTokens, record.costUsd, record.iterations, record.stopCause,
          record.commits, record.filesChanged, record.testsRun, record.testsPassed,
          record.openedPr ? 1 : 0, record.updatedPr ? 1 : 0,
        ],
      );
      return true;
    } catch {
      return false;
    }
  }

  getSessionTelemetry(sessionId: string): SessionTelemetry | null {
    const r = this.db.query("SELECT * FROM work_session_telemetry WHERE session_id = ?").get(sessionId) as Row | null;
    return r ? toSessionTelemetry(r) : null;
  }

  /** Session telemetry records whose end falls in `[since, until)`; either bound may be omitted. */
  listSessionTelemetry(range: { since?: string; until?: string; workId?: string } = {}): SessionTelemetry[] {
    const conds: string[] = [];
    const params: string[] = [];
    if (range.since) { conds.push("at >= ?"); params.push(range.since); }
    if (range.until) { conds.push("at < ?"); params.push(range.until); }
    if (range.workId) { conds.push("work_id = ?"); params.push(range.workId); }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    return (this.db.query(`SELECT * FROM work_session_telemetry ${where} ORDER BY at, session_id`).all(...params) as Row[])
      .map(toSessionTelemetry);
  }

  /**
   * Marks the ended session that opened (or updated) the work's pull request. A flag is only ever raised, never
   * cleared: the session that published is the one the work's PR event followed.
   */
  markSessionPullRequest(sessionId: string, kind: "opened" | "updated"): boolean {
    try {
      // One column per kind, so opening a pull request never also marks the session as having updated one.
      this.db.run(
        kind === "opened"
          ? "UPDATE work_session_telemetry SET opened_pr = 1 WHERE session_id = ?"
          : "UPDATE work_session_telemetry SET updated_pr = 1 WHERE session_id = ?",
        [sessionId],
      );
      return true;
    } catch {
      return false;
    }
  }

  // ---- review claims (rfcclub/anima#823) ------------------------------------
  // One row per review one pool reviewer holds on a pull request, so the claim path can count load from data the
  // service already has, never from a GitHub call. A claim row is written when the review job is claimed and kept
  // after the review is posted (state `done`): the reviewer holds that review until its pull request closes or
  // merges, which is what frees the slot. A row dropped without a review (a released claim) frees the slot at once.

  /**
   * Counts the load the other claims hold and records this claim in one transaction (rfcclub/anima#823 review). The
   * caller decides inside `admit` from those counts: true admits the claim and records it, false refuses it and writes
   * nothing, so a refused claim never leaves a row behind and the decision can never disagree with the reservation.
   * The claimed pull request and the claiming reviewer are excluded from both counts, so a re-review is never refused by
   * a cap it is not adding to. The two pieces of holding evidence are reported separately, because each cap is exempt
   * on its own scope: holding the pull request exempts the open-review cap, while the head cap is exempted only by
   * holding the claimed head itself — a reviewer returning from an earlier head is a new reviewer on this one and does
   * add to it (rfcclub/anima#1028).
   *
   * The transaction is taken with `BEGIN IMMEDIATE`, so the write lock is held before the counts are read: two claims
   * on separate connections cannot both read an available slot and then both insert (rfcclub/anima#823 review). The
   * result is typed, so a caller can tell a refusal from a reservation that failed to be written and never runs a
   * review without a recorded row.
   *
   * A lock this connection could not take within `busy_timeout` is reported as `busy`, not thrown: another writer
   * holding the store is a reason to offer the job again, never a failed review (rfcclub/anima#823 review).
   */
  reserveReviewClaim(input: {
    claimId: string; reviewerMeshId: string; repo: string; number: number; head: string;
    /** The queue's own lease expiry for the claim, in epoch ms: the evidence that keeps an unposted row alive. */
    leaseExpiresAt?: number;
    admit: (counts: ReviewClaimCounts) => boolean;
  }): ReviewClaimReservation {
    const reviewer = input.reviewerMeshId.toLowerCase();
    const repo = input.repo.toLowerCase();
    const head = input.head.toLowerCase();
    try {
      return this.db.transaction((): ReviewClaimReservation => {
        this.pruneReviewClaims();
        // An existing row for this claim is the same reservation: idempotent, and it must not be counted against itself.
        const existing = this.db.query(
          "SELECT reviewer_mesh_id, repo, number FROM review_claims WHERE claim_id = ?",
        ).get(input.claimId) as { reviewer_mesh_id: string; repo: string; number: number } | null;
        if (existing) {
          if (existing.reviewer_mesh_id !== reviewer || existing.repo !== repo || existing.number !== input.number) {
            return { kind: "conflict" };
          }
          // The same claim being reserved again is the same live reservation, and this call is itself fresh evidence:
          // its lease is pushed forward so a retried claim is never pruned from under the worker running it.
          if (input.leaseExpiresAt !== undefined) {
            this.db.run(
              "UPDATE review_claims SET lease_expires_at = ?, updated_at = ? WHERE claim_id = ? AND state = 'claimed'",
              [input.leaseExpiresAt, this.stamp(), input.claimId],
            );
          }
          return { kind: "existing" };
        }
        const otherOpenReviews = (this.db.query(
          "SELECT COUNT(DISTINCT repo || '#' || number) AS n FROM review_claims WHERE reviewer_mesh_id = ? AND NOT (repo = ? AND number = ?)",
        ).get(reviewer, repo, input.number) as { n: number }).n;
        const otherReviewersOnHead = (this.db.query(
          "SELECT COUNT(DISTINCT reviewer_mesh_id) AS n FROM review_claims WHERE repo = ? AND number = ? AND head = ? AND reviewer_mesh_id <> ?",
        ).get(repo, input.number, head, reviewer) as { n: number }).n;
        // Whether this reviewer already holds this very pull request: then this claim adds no open pull request, so the
        // open cap never refuses it — not even one the reviewer is already above (rfcclub/anima#823 review).
        const holdsTarget = (this.db.query(
          "SELECT EXISTS(SELECT 1 FROM review_claims WHERE reviewer_mesh_id = ? AND repo = ? AND number = ?) AS held",
        ).get(reviewer, repo, input.number) as { held: number }).held === 1;
        // The head cap is per head, so its exemption needs head evidence: a reviewer returning from an earlier head is
        // a new reviewer on this one and does add to it (rfcclub/anima#1028).
        const holdsHeadTarget = (this.db.query(
          "SELECT EXISTS(SELECT 1 FROM review_claims WHERE reviewer_mesh_id = ? AND repo = ? AND number = ? AND head = ?) AS held",
        ).get(reviewer, repo, input.number, head) as { held: number }).held === 1;
        if (!input.admit({ otherOpenReviews, otherReviewersOnHead, holdsTarget, holdsHeadTarget })) return { kind: "refused" };
        const written = this.db.run(
          "INSERT OR IGNORE INTO review_claims (claim_id, reviewer_mesh_id, repo, number, head, state, created_at, updated_at, lease_expires_at) VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?)",
          [input.claimId, reviewer, repo, input.number, head, this.stamp(), this.stamp(), input.leaseExpiresAt ?? null],
        );
        // A row for this claim_id is what the review runs under: without one, the caller must not start the review.
        return written.changes > 0 ? { kind: "reserved" } : { kind: "conflict" };
      }).immediate();
    } catch (error) {
      // Only a lock this connection could not take within `busy_timeout` is `busy`: nothing was decided or written, so
      // the caller hands the claim back instead of failing the review. Any other error is a store fault and thrown.
      if (!isSqliteBusy(error)) throw error;
      return { kind: "busy" };
    }
  }

  /**
   * Writes a work's current outcome, replacing an earlier one.
   *
   * The row is the work's **current terminal outcome**, never a history of terminal transitions: `blocked` is
   * recoverable and `clearOutcome` deletes it as soon as the work is runnable again (a transition back, a new session,
   * a limit continuation, an operator recovery), while `accepted` and `closed` are final and a later row may only
   * replace them with the true current result. Reporting therefore reads this row, not the transition log, so a work
   * that recovered from a block is never reported blocked while it runs again.
   *
   * Reasons are bounded codes produced by `boundedReason` (the clause before the first colon, lowercased, 60 characters
   * at most), so raw error text or anything a model wrote can never be persisted here.
   *
   * Returns false when the write failed, never throwing into the transition that produced it.
   */
  recordOutcomeTelemetry(record: WorkOutcomeTelemetry): boolean {
    try {
      this.db.run(
        `INSERT INTO work_outcomes
           (work_id, author, state, reason, at, sessions, wall_ms, cost_usd, approval_to_pr_ms, approval_to_merge_ms, review_rounds)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(work_id) DO UPDATE SET
           author = excluded.author, state = excluded.state, reason = excluded.reason, at = excluded.at,
           sessions = excluded.sessions, wall_ms = excluded.wall_ms, cost_usd = excluded.cost_usd,
           approval_to_pr_ms = excluded.approval_to_pr_ms, approval_to_merge_ms = excluded.approval_to_merge_ms,
           review_rounds = excluded.review_rounds`,
        [
          record.workId, record.author, record.state, record.reason, record.at, record.sessions, record.wallMs,
          record.costUsd, record.approvalToPrMs, record.approvalToMergeMs, record.reviewRounds,
        ],
      );
      return true;
    } catch {
      return false;
    }
  }

  getOutcomeTelemetry(workId: string): WorkOutcomeTelemetry | null {
    const r = this.db.query("SELECT * FROM work_outcomes WHERE work_id = ?").get(workId) as Row | null;
    return r ? toOutcomeTelemetry(r) : null;
  }

  /** Outcome records whose end falls in `[since, until)`; either bound may be omitted. */
  listOutcomeTelemetry(range: { since?: string; until?: string } = {}): WorkOutcomeTelemetry[] {
    const conds: string[] = [];
    const params: string[] = [];
    if (range.since) { conds.push("at >= ?"); params.push(range.since); }
    if (range.until) { conds.push("at < ?"); params.push(range.until); }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    return (this.db.query(`SELECT * FROM work_outcomes ${where} ORDER BY at, work_id`).all(...params) as Row[])
      .map(toOutcomeTelemetry);
  }

  /**
   * Records fresh lease evidence for a claim the queue has just confirmed still live (rfcclub/anima#823 review): the
   * row's `lease_expires_at` is pushed forward, so an unposted claim is expired only once its lease really stopped
   * being renewed — never by the wall clock alone.
   */
  renewReviewClaim(input: { claimId: string; leaseExpiresAt: number }): void {
    this.db.run(
      "UPDATE review_claims SET lease_expires_at = ?, updated_at = ? WHERE claim_id = ? AND state = 'claimed'",
      [input.leaseExpiresAt, this.stamp(), input.claimId],
    );
  }

  /** The review was posted: the pull request stays counted as one the reviewer holds until it closes or merges. */
  completeReviewClaim(claimId: string): void {
    this.db.run("UPDATE review_claims SET state = 'done', updated_at = ? WHERE claim_id = ?", [this.stamp(), claimId]);
  }

  /** The claim ended without a review (released, lost, failed): it never counted and is removed. */
  dropReviewClaim(claimId: string): void {
    this.db.run("DELETE FROM review_claims WHERE claim_id = ?", [claimId]);
  }

  /** A pull request closed or merged: nobody holds a review on it any more, so every slot it held is freed. */
  finishReviewClaims(input: { repo: string; number: number }): void {
    this.db.run("DELETE FROM review_claims WHERE repo = ? AND number = ?", [input.repo.toLowerCase(), input.number]);
  }

  /** Open pull requests one reviewer holds a review or a live claim on right now. */
  openReviewCountForReviewer(reviewerMeshId: string): number {
    const row = this.db.query(
      "SELECT COUNT(DISTINCT repo || '#' || number) AS n FROM review_claims WHERE reviewer_mesh_id = ?",
    ).get(reviewerMeshId.toLowerCase()) as { n: number };
    return row.n;
  }

  /** Reviewers already on one pull request head: a review written on it, or a live claim for it. */
  reviewersOnHead(input: { repo: string; number: number; head: string }): number {
    const row = this.db.query(
      "SELECT COUNT(DISTINCT reviewer_mesh_id) AS n FROM review_claims WHERE repo = ? AND number = ? AND head = ?",
    ).get(input.repo.toLowerCase(), input.number, input.head.toLowerCase()) as { n: number };
    return row.n;
  }

  /** The pull requests of one repository that carry a review-claim row right now. */
  reviewClaimNumbers(repo: string): number[] {
    return (this.db.query(
      "SELECT DISTINCT number FROM review_claims WHERE repo = ? ORDER BY number",
    ).all(repo.toLowerCase()) as Array<{ number: number }>).map((row) => row.number);
  }

  /**
   * The last pull request number an assignee-mode poll read for its state in one repository, or null when no poll has
   * read one yet (rfcclub/anima#1029). The next poll starts after it and wraps, so the bounded per-poll read advances
   * instead of re-reading the same first numbers forever.
   */
  reviewClaimReadCursor(repo: string): number | null {
    const row = this.db.query(
      "SELECT last_number FROM review_claim_read_cursors WHERE repo = ?",
    ).get(repo.toLowerCase()) as { last_number: number } | null;
    return row ? row.last_number : null;
  }

  /**
   * Records where the bounded per-claim state read of an assignee-mode poll stopped, so the next poll of that
   * repository starts after it (rfcclub/anima#1029). One row per repository: a poll that read nothing leaves the
   * cursor where it was.
   */
  recordReviewClaimRead(input: { repo: string; number: number }): void {
    this.db.run(
      "INSERT INTO review_claim_read_cursors (repo, last_number) VALUES (?, ?) ON CONFLICT(repo) DO UPDATE SET last_number = excluded.last_number",
      [input.repo.toLowerCase(), input.number],
    );
  }

  /**
   * Replaces the set of claim numbers whose state read failed on the latest assignee-mode poll of one repository
   * (rfcclub/anima#1029 review): the next poll reads them first, so a failed read is retried on a later poll instead
   * of being skipped for a whole cycle of the window. The whole set is rewritten, so a claim whose read succeeded (or
   * which left the store) is forgotten.
   */
  recordReviewClaimReadFailures(input: { repo: string; numbers: number[] }): void {
    const repo = input.repo.toLowerCase();
    this.db.transaction(() => {
      this.db.run("DELETE FROM review_claim_read_failures WHERE repo = ?", [repo]);
      for (const number of input.numbers) {
        this.db.run(
          "INSERT INTO review_claim_read_failures (repo, number) VALUES (?, ?) ON CONFLICT(repo, number) DO NOTHING",
          [repo, number],
        );
      }
    })();
  }

  /**
   * The claim numbers whose state read failed on the latest assignee-mode poll of one repository, ascending; empty
   * when that poll read every claim it attempted (rfcclub/anima#1029 review).
   */
  reviewClaimReadFailures(repo: string): number[] {
    return (this.db.query(
      "SELECT number FROM review_claim_read_failures WHERE repo = ? ORDER BY number",
    ).all(repo.toLowerCase()) as Array<{ number: number }>).map((row) => row.number);
  }

  /**
   * Clears only an *unposted* claim whose lease evidence says it is dead (rfcclub/anima#823 review). A `done` row — a
   * review that was posted — is never pruned here: it stops counting only when its pull request is known closed or
   * merged, so a long but live review can never have its slot handed to somebody else.
   *
   * A `claimed` row is expired on the lease the queue itself confirmed for it: every heartbeat renews
   * `lease_expires_at`, so a row whose lease has run out is one nobody is holding any more. A row with no lease
   * evidence at all (written before this evidence existed) falls back to the untouched-for-a-day bound, so a crash
   * cannot block its reviewer forever. The prune runs inside the reservation transaction, before the counts are read,
   * so a reviewer whose own stale row is what fills its cap still reaches it.
   */
  private pruneReviewClaims(): void {
    const now = this.now();
    this.db.run(
      "DELETE FROM review_claims WHERE state = 'claimed' AND ((lease_expires_at IS NOT NULL AND lease_expires_at < ?) OR (lease_expires_at IS NULL AND updated_at IS NOT NULL AND updated_at < ?))",
      [now, new Date(now - REVIEW_CLAIM_LEASE_MS).toISOString()],
    );
  }

}
