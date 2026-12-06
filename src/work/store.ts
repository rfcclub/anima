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
import { loadWorkConfig, parseStoredCaps, type WorkCaps, type WorkConfig } from "./config";
import { isCleanStopStatus } from "./generated-excludes";

export type WorkState = "queued" | "running" | "checkpointed" | "in-review" | "revising" | "accepted" | "blocked";

export interface WorkRecord {
  workId: string;
  repo: string;
  issue: number;
  approvedDigest: string;
  author: string;
  provider: string;
  model: string;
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
  purpose: "review" | "revise" | "confirm";
  payload: unknown;
  status: "pending" | "done";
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
  /** Extra time past the deadline for the handoff task (0 when the adapter has none). */
  graceMs: number;
  startedAt: string;
  endedAt: string | null;
  stopCause: string | null;
  iterations: number;
  execMs: number;
  endedUnknown: boolean;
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
  /** The session's own test runs; null when the host has no record of them. */
  testsRun: number | null;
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

export interface CreateWorkInput {
  repo: string;
  issue: number;
  /** Content digest of the approved issue (hex), carried in the job's work reference. */
  approvedDigest: string;
  config: WorkConfig;
  /** The id from the job's work reference; generated when absent. */
  workId?: string;
}

export interface CreateWorkResult {
  created: boolean;
  work: WorkRecord;
  /** Set when a work for this issue is active under a different approved digest. */
  refused?: "approval changed";
}

export type ReserveResult =
  | { ok: true; session: SessionRecord; maxIterations: number; deadlineMs: number }
  | { ok: false; reason: "no-work" | "state" | "sessions" | "time" };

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
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DIGEST = /^[0-9a-f]{12,64}$/i;
const WORK_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const SECRET_KEY = /token|secret|password|authorization|capability|transcript|credential|api[-_]?key/i;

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

const id = (prefix: string) => prefix + randomBytes(5).toString("hex");

type Row = Record<string, unknown>;

function toWork(r: Row): WorkRecord {
  return {
    workId: r.work_id as string,
    repo: r.repo as string,
    issue: r.issue as number,
    approvedDigest: r.approved_digest as string,
    author: r.author as string,
    provider: r.provider as string,
    model: r.model as string,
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

function toSession(r: Row): SessionRecord {
  return {
    sessionId: r.session_id as string,
    workId: r.work_id as string,
    no: r.no as number,
    jobId: r.job_id as string,
    claimId: r.claim_id as string,
    generation: r.generation as number,
    deadlineMs: r.deadline_ms as number,
    graceMs: (r.grace_ms as number | null) ?? 0,
    startedAt: r.started_at as string,
    endedAt: (r.ended_at as string | null) ?? null,
    stopCause: (r.stop_cause as string | null) ?? null,
    iterations: r.iterations as number,
    execMs: r.exec_ms as number,
    endedUnknown: (r.ended_unknown as number) === 1,
    kind: (r.kind as string | null) === "revise" ? "revise" : "start-work",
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

function toOutbox(r: Row): OutboxEntry {
  return {
    key: r.key as string, workId: r.work_id as string, purpose: r.purpose as OutboxEntry["purpose"],
    payload: JSON.parse(r.payload_json as string), status: r.status as OutboxEntry["status"],
    attempts: r.attempts as number, retryAt: r.retry_at as number, lastError: (r.last_error as string | null) ?? null,
  };
}

/**
 * A bounded reason code for a blocked outcome: the clause before the first colon, lowercased and cut to 60
 * characters. Raw error text and anything a model wrote must never be persisted, but the leading clause is the
 * lane's own wording ("approval changed", "sessions exhausted (...)").
 */
export function boundedReason(reason: string | null): string | null {
  if (!reason) return null;
  const head = reason.split(":")[0]!.trim().toLowerCase();
  if (head.length === 0) return null;
  return head.length > 60 ? head.slice(0, 60) : head;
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

/** A block written when a work reached its time or session limit; only such a block may be continued. */
export const LIMIT_BLOCK_REASON = /^(?:execution time limit reached|sessions exhausted \(\d+ of \d+ used\))(?:; publish fallback declined: .*)?$/;

export class WorkStore {
  private readonly now: () => number;
  private readonly rootBase: string;
  private readonly readSessionCost: ((workId: string, sessionNo: number) => { costUsd: number | null } | null) | null;
  private readonly log: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;

  private constructor(private readonly db: Database, options: StoreOptions) {
    this.now = options.now ?? Date.now;
    this.rootBase = options.rootBase ?? process.env.ANIMA_WORK_ROOT ?? join(homedir(), ".anima", "work");
    this.readSessionCost = options.readSessionCost ?? null;
    this.log = options.log ?? (() => {});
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
    for (const column of ["pr_number INTEGER", "pr_head TEXT", "pr_url TEXT", "start_job_id TEXT"]) {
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
    const sessionColumns = (this.db.query("PRAGMA table_info(work_sessions)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!sessionColumns.includes("adapter")) this.db.run("ALTER TABLE work_sessions ADD COLUMN adapter TEXT");
    // Extra time past the deadline the executor may use for the handoff task; charged in full if the host crashes.
    if (!sessionColumns.includes("grace_ms")) this.db.run("ALTER TABLE work_sessions ADD COLUMN grace_ms INTEGER NOT NULL DEFAULT 0");
    // What the session was for: its kind must survive a restart, so recovery records it as what it was (#715).
    if (!sessionColumns.includes("kind")) this.db.run("ALTER TABLE work_sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'start-work'");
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
      const at = this.stamp();
      this.db.run(
        `INSERT INTO works (work_id, repo, issue, approved_digest, author, provider, model, state, branch, root, caps_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
        [
          workId, input.repo, input.issue, input.approvedDigest.toLowerCase(),
          input.config.author, input.config.provider, input.config.model,
          `work/${input.issue}-${workId}`, join(this.rootBase, input.repo, workId),
          JSON.stringify(input.config.caps), at, at,
        ],
      );
      this.writeEvent(workId, "created", { repo: input.repo, issue: input.issue, author: input.config.author });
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
   * Removes the outcome row of a work that is running again. A `closed` row is final (the pull request closed
   * without merge) and is kept: only a stale `blocked` snapshot is cleared by a recovery. Never throws.
   */
  private clearOutcome(workId: string): void {
    try {
      this.db.run("DELETE FROM work_outcomes WHERE work_id = ? AND state = 'blocked'", [workId]);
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
    const sessions = this.listSessionTelemetry({}).filter((row) => row.workId === workId);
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

  // ---- sessions and caps -------------------------------------------------------

  /**
   * The running work wall is spent. It never applies once a pull request is recorded (see reserveSession), and
   * recovery and retry use the same rule so the three gates cannot disagree.
   */
  private wallSpent(work: WorkRecord, wallMs: number): boolean {
    return work.prNumber === null && wallMs <= work.execMsUsed;
  }

  /** Reserves and counts a session before it starts. Refuses, and blocks the work, when a cap is spent. */
  reserveSession(
    workId: string, claim: { jobId: string; claimId: string; kind?: "start-work" | "revise" }, adapter?: string, graceMs = 0,
  ): ReserveResult {
    return this.db.transaction((): ReserveResult => {
      const w = this.getWork(workId);
      if (!w) return { ok: false, reason: "no-work" };
      if (!RESERVABLE.has(w.state)) return { ok: false, reason: "state" };
      if (w.sessionsUsed >= w.caps.maxSessions) {
        this.blockIfOpen(workId, `sessions exhausted (${w.caps.maxSessions} of ${w.caps.maxSessions} used)`);
        return { ok: false, reason: "sessions" };
      }
      // A work that has recorded a pull request is in review or revising. Its revise sessions are bounded by
      // sessionWallMs and maxSessions, not by the running total workWallMs, which bounds the start-work sessions
      // before the first publish. (#379: the wall was spent by review rounds and stranded the PR.)
      const remaining = w.prNumber !== null ? w.caps.sessionWallMs : w.caps.workWallMs - w.execMsUsed;
      if (remaining <= 0) {
        this.blockIfOpen(workId, "execution time limit reached");
        return { ok: false, reason: "time" };
      }
      const deadlineMs = Math.min(w.caps.sessionWallMs, remaining);
      const no = w.sessionsUsed + 1;
      const sessionId = id("s");
      this.db.run(
        `INSERT INTO work_sessions (session_id, work_id, no, job_id, claim_id, generation, deadline_ms, started_at, adapter, grace_ms, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sessionId, workId, no, claim.jobId, claim.claimId, w.generation + 1, deadlineMs, this.stamp(), adapter ?? null,
          Math.max(0, Math.floor(graceMs)), claim.kind === "revise" ? "revise" : "start-work"],
      );
      this.db.run(
        "UPDATE works SET sessions_used = ?, generation = ?, state = 'running', blocked_reason = NULL, updated_at = ? WHERE work_id = ?",
        [no, w.generation + 1, this.stamp(), workId],
      );
      // A work that starts a session is running again: a blocked outcome left by an earlier attempt is stale.
      this.clearOutcome(workId);
      this.writeEvent(workId, "session-reserved", { no, jobId: claim.jobId, claimId: claim.claimId, deadlineMs });
      return { ok: true, session: this.mustSession(sessionId), maxIterations: w.caps.maxIterationsPerSession, deadlineMs };
    })();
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
      this.demoteRunning(s.workId);
      this.writeEvent(s.workId, "session-closed", { no: s.no, stopCause: result.stopCause, iterations: result.iterations, execMs: result.execMs });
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
        // The handoff grace runs only after the working deadline, so a session that crashed before it is charged the deadline alone.
        const elapsedMs = this.now() - Date.parse(s.startedAt);
        const chargedMs = s.deadlineMs + (elapsedMs > s.deadlineMs ? s.graceMs : 0);
        this.db.run(
          "UPDATE work_sessions SET ended_at = ?, stop_cause = 'unknown', iterations = ?, exec_ms = ?, ended_unknown = 1 WHERE session_id = ?",
          [this.stamp(), w.caps.maxIterationsPerSession, chargedMs, s.sessionId],
        );
        this.charge(s.workId, w.caps.maxIterationsPerSession, chargedMs);
        this.demoteRunning(s.workId);
        this.writeEvent(s.workId, "session-recovered", { no: s.no, chargedMs, outcome: "unknown" });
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

  /** Grant one original allowance after the current trusted terminal limit stop. The caller holds the work lock. */
  continueAfterLimit(input: {
    workId: string; root: string; generation: number; sessionId: string;
    jobType: "start-work" | "revise"; state: "checkpointed" | "blocked";
  }): WorkRecord | null {
    return this.db.transaction(() => {
      const work = this.getWork(input.workId);
      if (!work || input.jobType !== "start-work" || work.prNumber !== null || work.state !== input.state ||
          work.root !== input.root || work.generation !== input.generation) return null;
      // A trusted old stop must not undo a later block for another reason.
      if (work.state === "blocked" && !LIMIT_BLOCK_REASON.test(work.blockedReason ?? "")) return null;
      if (work.sessionsUsed < work.caps.maxSessions && !this.wallSpent(work, work.caps.workWallMs)) return null;
      const sessions = this.listSessions(work.workId);
      const latest = sessions.at(-1);
      if (sessions.length !== work.sessionsUsed || sessions.some((session, i) => session.no !== i + 1 || session.endedAt === null) ||
          !latest || latest.sessionId !== input.sessionId || latest.endedUnknown || latest.generation !== work.generation ||
          (latest.stopCause !== "deadline" && latest.stopCause !== "max_reached")) return null;
      const stop = this.getStop(latest.sessionId);
      if (!stop || stop.workId !== work.workId || !stop.trusted || stop.cessation !== "proven" || stop.interrupted ||
          stop.stopCause !== latest.stopCause) return null;
      const continuations = this.listEvents(work.workId).filter((event) => event.kind === "limit-continuation");
      if (continuations.length >= work.caps.maxContinuations || continuations.some((event) =>
          (event.detail as { sessionId?: unknown } | null)?.sessionId === latest.sessionId)) return null;
      let baseCaps: WorkCaps;
      try {
        const first = continuations[0]?.detail as { baseCaps?: unknown } | undefined;
        baseCaps = first ? parseStoredCaps(JSON.stringify(first.baseCaps)) : work.caps;
      } catch {
        return null;
      }
      const caps = { ...work.caps, maxSessions: work.caps.maxSessions + baseCaps.maxSessions,
        workWallMs: work.caps.workWallMs + baseCaps.workWallMs };
      if (!Number.isSafeInteger(caps.maxSessions) || !Number.isSafeInteger(caps.workWallMs) ||
          caps.maxSessions <= work.sessionsUsed || this.wallSpent(work, caps.workWallMs)) return null;
      this.db.run("UPDATE works SET state = 'checkpointed', blocked_reason = NULL, caps_json = ?, updated_at = ? WHERE work_id = ?",
        [JSON.stringify(caps), this.stamp(), work.workId]);
      // The work runs again, so its earlier blocked outcome is stale: clear it on this direct transition too.
      this.clearOutcome(work.workId);
      this.writeEvent(work.workId, "limit-continuation", { n: continuations.length + 1, stopCause: latest.stopCause,
        sessionId: latest.sessionId, baseCaps, previousCaps: work.caps, caps });
      return this.mustGet(work.workId);
    }).immediate();
  }

  /**
   * Explicit operator recovery. The caller holds the per-work supervisor lock and supplies the tree check.
   * The write transaction also fences the session/state checks and audit event against another DB writer.
   */
  recoverBlockedWork(input: {
    workId: string; root: string; caps: Partial<WorkCaps>; base: string;
    /** Read-only: inspect the tree and plan any generated-file cleanup. Never mutates. */
    plan: (work: WorkRecord) => { ok: true; removed: string[] } | { ok: false; reason: string };
    /** Mutating: perform the planned cleanup and re-verify the tree. Runs only after every check passed. */
    apply: (removed: readonly string[]) => { ok: true; removedGenerated: string[] } | { ok: false; reason: string };
  }): WorkRecord {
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
        // establish nothing, and the check removes them before verifying the tree.
        if (!isCleanStopStatus(stop.status)) {
          throw new Error("recovery refused: dirty checkpoint contents cannot be verified from Git status");
        }
        const planned = input.plan(work);
        if (!planned.ok) throw new Error(planned.reason);

        // Every cap check runs before anything is removed: a refused recovery must not delete a byte.
        const caps = loadWorkConfig({ caps: { ...work.caps, ...input.caps } }).caps;
        if (caps.maxSessions <= work.sessionsUsed) throw new Error("recovery refused: session limit is already exhausted");
        if (this.wallSpent(work, caps.workWallMs)) throw new Error("recovery refused: execution time limit is already exhausted");

        const applied = input.apply(planned.removed);
        if (!applied.ok) throw new Error(applied.reason);
        removedGenerated = applied.removedGenerated;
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
        removedGenerated,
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
      if (work.state !== "checkpointed" || work.root !== input.root || work.generation !== input.generation ||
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
      if (work.caps.maxSessions <= work.sessionsUsed || this.wallSpent(work, work.caps.workWallMs)) {
        throw new Error("retry refused: work budget is exhausted");
      }
      const events = this.listEvents(work.workId);
      const recovery = events.filter((event) => event.kind === "operator-recovery").at(-1);
      if (!recovery || recovery.seq !== input.recoverySeq ||
          events.some((event) => event.kind === "session-reserved" && event.seq > recovery.seq)) {
        throw new Error("retry refused: work has no unused operator recovery");
      }
      const key = `revise-retry:${work.workId}@${input.head}:recovery:${recovery.seq}`;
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

  // ---- pull request and outbox -------------------------------------------------

  recordPullRequest(workId: string, pr: { number: number; head: string; url: string }): void {
    const hadPullRequest = this.getWork(workId)?.prNumber != null;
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

  /** Returns false when an operation with this key already exists (done or pending). */
  enqueueOutbox(entry: { key: string; workId: string; purpose: OutboxEntry["purpose"]; payload: unknown }): boolean {
    const r = this.db.run(
      "INSERT OR IGNORE INTO work_outbox (key, work_id, purpose, payload_json, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
      [entry.key, entry.workId, entry.purpose, JSON.stringify(redact(entry.payload)), this.stamp()],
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

  retryOutbox(key: string, retryAtMs: number, error: string): void {
    this.db.run("UPDATE work_outbox SET attempts = attempts + 1, retry_at = ?, last_error = ? WHERE key = ? AND status = 'pending'", [retryAtMs, error.slice(0, 300), key]);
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
      const tool = step.toolName === "bash" || step.toolName === "read" || step.toolName === "write" ||
        step.toolName === "edit" || step.toolName === "publish" ? step.toolName : "unknown";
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

  // ---- events ------------------------------------------------------------------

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
  listSessionTelemetry(range: { since?: string; until?: string } = {}): SessionTelemetry[] {
    const conds: string[] = [];
    const params: string[] = [];
    if (range.since) { conds.push("at >= ?"); params.push(range.since); }
    if (range.until) { conds.push("at < ?"); params.push(range.until); }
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
}
