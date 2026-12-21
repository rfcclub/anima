/**
 * Pull-based work order queue for ANIMA's work lane revamp (#917).
 *
 * Replaces per-work resumption with durable pullable work orders stored in ANIMA's
 * work database (`work_orders`). Agents query and atomically claim orders assigned
 * to them, mark them done upon opening a PR or pushing a fix, or drop an unfinished
 * order while atomically enqueueing a fresh handoff order carrying a handoff note.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createWorkOpaqueId, resolveWorkDbPath } from "./store";
import { HANDOFF_MAX_CHARS } from "./work-order";

export type WorkOrderKind = "implement" | "resolve-review" | "review";
export type WorkOrderState = "open" | "claimed" | "done" | "dropped";
export type WorkOrderCredits = number | "unreported";

/**
 * Orders are consumed in two independent lanes (#935). The lane is a pure function of the kind, so it needs no
 * stored column: the work lane executes `implement` and `resolve-review` orders, the review lane executes `review`.
 */
export type WorkOrderLane = "work" | "review";

const LANE_KINDS: Readonly<Record<WorkOrderLane, readonly WorkOrderKind[]>> = {
  work: ["implement", "resolve-review"],
  review: ["review"],
};

/** The lane that consumes orders of `kind`. */
export function laneOfKind(kind: WorkOrderKind): WorkOrderLane {
  return kind === "review" ? "review" : "work";
}

/** The order kinds a worker of `lane` may pull. Throws a RangeError for an unknown lane. */
export function kindsOfLane(lane: WorkOrderLane): readonly WorkOrderKind[] {
  const kinds = LANE_KINDS[assertLane(lane)];
  return [...kinds];
}

/** Fail closed: an unknown lane is refused, never treated as "all lanes". */
function assertLane(lane: unknown): WorkOrderLane {
  if (lane !== "work" && lane !== "review") {
    throw new RangeError(`invalid work order lane: ${String(lane)}`);
  }
  return lane;
}

function laneKindsSql(lane: WorkOrderLane): { sql: string; params: string[] } {
  const kinds = LANE_KINDS[lane];
  return { sql: `kind IN (${kinds.map(() => "?").join(", ")})`, params: [...kinds] };
}

/** Default maximum handoff chain length before an unfinished order stops churning (#917). */
export const DEFAULT_MAX_HANDOFF_DEPTH = 5;
/** Highest review-order round reached by transient-failure retries on one head (rounds 0..4 = five attempts). */
export const REVIEW_RETRY_MAX_ROUND = 4;
/** Structured `drop_reason` recorded when `handoff()` stops a chain at `maxDepth` (#1106). */
export const DROP_REASON_HANDOFF_DEPTH_CAP = "handoff-depth-cap";

export interface WorkOrder {
  orderId: string;
  uniqueKey: string;
  kind: WorkOrderKind;
  repo: string;
  issue: number | null;
  prNumber: number | null;
  prHead: string | null;
  reviewRound: number;
  assignee: string | null;
  excludedAgents: string[];
  priority: number;
  state: WorkOrderState;
  handoffNote: string | null;
  dropReason?: string | null;
  parentOrderId: string | null;
  claimedAt: string | null;
  doneAt: string | null;
  /** The check loop's backoff: the order is not pullable before this instant (null means due now). */
  notBefore: string | null;
  claimReclaims: number;
  credits: WorkOrderCredits | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnqueueWorkOrderInput {
  kind: WorkOrderKind;
  repo: string;
  issue?: number | null;
  prNumber?: number | null;
  prHead?: string | null;
  reviewRound?: number;
  assignee?: string | null;
  excludedAgents?: readonly string[];
  priority?: number;
  handoffNote?: string | null;
  /** ISO instant before which a pull will not take this order; defaults to due now. */
  notBefore?: string | null;
}

export interface EnqueueWorkOrderResult {
  created: boolean;
  order: WorkOrder;
}

export type ClaimWorkOrderResult =
  | { ok: true; order: WorkOrder }
  | { ok: false; reason: "not-found" | "not-open" | "assigned-to-other" | "wrong-lane" | "excluded-author"; order?: WorkOrder };

export type CompleteWorkOrderResult =
  | { ok: true; order: WorkOrder }
  | { ok: false; reason: "not-found" | "not-claimed" | "wrong-assignee"; order?: WorkOrder };

export type HandoffWorkOrderResult =
  | { ok: true; previous: WorkOrder; next: WorkOrder }
  | { ok: false; reason: "not-found" | "not-claimed" | "wrong-assignee" | "depth-cap-reached"; order?: WorkOrder };

export type ReleaseStaleClaimResult =
  | { ok: true; action: "requeued" | "dropped"; order: WorkOrder }
  | { ok: false; reason: "not-found" | "not-claimed"; order?: WorkOrder };

export type DropWorkOrderResult =
  | { ok: true; order: WorkOrder }
  | { ok: false; reason: "not-found" | "already-terminal"; order?: WorkOrder };

export interface ListWorkOrdersFilter {
  assignee?: string | null;
  state?: WorkOrderState | WorkOrderState[];
  kind?: WorkOrderKind;
  /** Restrict to the kinds consumed by one lane (#935). */
  lane?: WorkOrderLane;
  repo?: string;
}

export interface WorkOrderLaneStats {
  total: number;
  counts: Record<WorkOrderState, number>;
  oldestActiveAt: string | null;
  oldestOpenAt: string | null;
}

export interface WorkOrderStats {
  total: number;
  counts: Record<WorkOrderState, number>;
  reclaimsTotal: number;
  maxHandoffDepth: number;
  oldestActiveAt: string | null;
  /** The same state counts split by lane; the two lanes sum to the totals above (#935). */
  lanes: Record<WorkOrderLane, WorkOrderLaneStats>;
  /** The same state counts split by order kind (#935). */
  kinds: Record<WorkOrderKind, WorkOrderLaneStats>;
}

const VALID_KINDS = new Set<WorkOrderKind>(["implement", "resolve-review", "review"]);
const VALID_STATES = new Set<WorkOrderState>(["open", "claimed", "done", "dropped"]);
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEAD_RE = /^[A-Za-z0-9_./-]{1,128}$/;
const AGENT_RE = /^[A-Za-z0-9_.-]{1,80}$/;

function assertPositiveInt(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${field} must be a positive integer`);
  }
  return value;
}

function normalizeOptionalHead(head: string | null | undefined): string | null {
  if (head === undefined || head === null) return null;
  const trimmed = head.trim();
  if (!trimmed) return null;
  if (!HEAD_RE.test(trimmed)) {
    throw new RangeError("prHead contains invalid characters");
  }
  return trimmed.toLowerCase();
}

function normalizeOptionalAssignee(assignee: string | null | undefined): string | null {
  if (assignee === undefined || assignee === null) return null;
  const trimmed = assignee.trim();
  if (!trimmed) return null;
  if (!AGENT_RE.test(trimmed)) {
    throw new RangeError("assignee must be a valid agent identifier");
  }
  return trimmed;
}

function normalizeRequiredAgent(agent: string): string {
  const normalized = normalizeOptionalAssignee(agent);
  if (!normalized) throw new RangeError("agent must be a non-empty identifier");
  return normalized;
}

function normalizeOptionalNotBefore(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new RangeError("notBefore must be an ISO timestamp");
  return new Date(ms).toISOString();
}

function normalizeOptionalHandoff(note: string | null | undefined): string | null {
  if (note === undefined || note === null) return null;
  const trimmed = note.trim();
  if (!trimmed) return null;
  if (trimmed.length > HANDOFF_MAX_CHARS) {
    throw new RangeError(`handoffNote exceeds ${HANDOFF_MAX_CHARS} characters`);
  }
  return trimmed;
}

export function normalizeOrderCredits(credits: WorkOrderCredits | null | undefined): string | null {
  if (credits === undefined || credits === null) return null;
  if (credits === "unreported") return "unreported";
  if (typeof credits === "number" && Number.isFinite(credits) && credits >= 0) {
    return credits === 0 ? "0" : String(credits);
  }
  throw new RangeError("credits must be a non-negative finite number or 'unreported'");
}

function parseStoredCredits(raw: unknown): WorkOrderCredits | null {
  if (raw === null || raw === undefined) return null;
  if (raw === "unreported") return "unreported";
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? (raw === 0 ? 0 : raw) : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed === "unreported") return "unreported";
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed === 0 ? 0 : parsed;
  }
  return null;
}

function normalizeExcludedAgents(agents: readonly string[] | undefined): string[] {
  if (!agents || agents.length === 0) return [];
  const unique = new Set<string>();
  for (const agent of agents) {
    unique.add(normalizeRequiredAgent(agent).toLowerCase());
  }
  return [...unique].sort();
}

// Legacy rows stored comma-delimited ",a,b,"; only pass valid JSON arrays to json_each (#1098).
const NOT_EXCLUDED_SQL = `(excluded_agents IS NULL OR CASE WHEN substr(excluded_agents, 1, 1) = '[' AND json_valid(excluded_agents) THEN NOT EXISTS (SELECT 1 FROM json_each(work_orders.excluded_agents) WHERE typeof(value) = 'text' AND lower(trim(value)) = lower(?)) ELSE instr(excluded_agents, ',' || lower(?) || ',') = 0 END)`;

function serializeExcludedAgents(agents: readonly string[]): string | null {
  return agents.length > 0 ? JSON.stringify(agents) : null;
}

function parseExcludedAgents(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  if (raw.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } catch {
      return [];
    }
  }
  return raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * Validates one order input the way `enqueue` does and returns the normalized row, so a caller that writes an order
 * (the scan, the migration, the orchestrator's `create`) fails closed at the same boundary (#917).
 */
export function normalizeEnqueueInput(input: EnqueueWorkOrderInput): {
  kind: WorkOrderKind;
  repo: string;
  issue: number | null;
  prNumber: number | null;
  prHead: string | null;
  reviewRound: number;
  assignee: string | null;
  excludedAgents: string[];
  priority: number;
  handoffNote: string | null;
  notBefore: string | null;
  uniqueKey: string;
} {
  if (!VALID_KINDS.has(input.kind)) {
    throw new RangeError(`invalid work order kind: ${String(input.kind)}`);
  }
  if (typeof input.repo !== "string" || !REPO_RE.test(input.repo)) {
    throw new RangeError("repo must match owner/name");
  }
  const issue = input.issue !== undefined && input.issue !== null ? assertPositiveInt(input.issue, "issue") : null;
  const prNumber = input.prNumber !== undefined && input.prNumber !== null ? assertPositiveInt(input.prNumber, "prNumber") : null;
  if (input.kind === "implement" && issue === null) {
    throw new RangeError("implement order requires issue");
  }
  if (input.kind !== "implement" && prNumber === null) {
    throw new RangeError(`${input.kind} order requires prNumber`);
  }
  const prHead = normalizeOptionalHead(input.prHead);
  if (input.kind !== "implement" && prHead === null) {
    throw new RangeError(`${input.kind} order requires prHead`);
  }
  const reviewRound = input.reviewRound ?? 0;
  if (!Number.isSafeInteger(reviewRound) || reviewRound < 0) {
    throw new RangeError("reviewRound must be a non-negative integer");
  }
  const priority = input.priority ?? 0;
  if (!Number.isSafeInteger(priority)) {
    throw new RangeError("priority must be a safe integer");
  }
  const assignee = normalizeOptionalAssignee(input.assignee);
  const excludedAgents = normalizeExcludedAgents(input.excludedAgents);
  if (assignee !== null && excludedAgents.includes(assignee.toLowerCase())) {
    throw new RangeError("assignee cannot be excluded on the same order");
  }
  const handoffNote = normalizeOptionalHandoff(input.handoffNote);
  const notBefore = normalizeOptionalNotBefore(input.notBefore);
  const uniqueKey = orderUniqueKey({
    kind: input.kind,
    repo: input.repo,
    issue,
    prNumber,
    prHead,
    reviewRound,
    assignee,
  });
  return {
    kind: input.kind,
    repo: input.repo,
    issue,
    prNumber,
    prHead,
    reviewRound,
    assignee,
    excludedAgents,
    priority,
    handoffNote,
    notBefore,
    uniqueKey,
  };
}

/**
 * Deterministic deduplication key per `(kind, issue or PR, PR head, review round[, review assignee])` (#917, #935).
 * Guarantees a periodic scan never creates the same order twice while allowing distinct pre-assigned CR review orders on one head.
 */
export function orderUniqueKey(input: {
  kind: WorkOrderKind;
  repo: string;
  issue?: number | null;
  prNumber?: number | null;
  prHead?: string | null;
  reviewRound?: number;
  assignee?: string | null;
}): string {
  const repo = input.repo.toLowerCase();
  const target = input.kind === "implement"
    ? `issue:${assertPositiveInt(input.issue ?? 0, "issue")}`
    : `pr:${assertPositiveInt(input.prNumber ?? 0, "prNumber")}`;
  const head = normalizeOptionalHead(input.prHead) ?? "-";
  const round = input.reviewRound ?? 0;
  if (!Number.isSafeInteger(round) || round < 0) {
    throw new RangeError("reviewRound must be a non-negative integer");
  }
  const assignee = input.kind === "review" ? normalizeOptionalAssignee(input.assignee)?.toLowerCase() : null;
  const suffix = assignee ? `:assignee:${assignee}` : "";
  return `${input.kind}:${repo}:${target}:${head}:${round}${suffix}`;
}

type Row = Record<string, unknown>;

function toWorkOrder(r: Row): WorkOrder {
  return {
    orderId: r.order_id as string,
    uniqueKey: r.unique_key as string,
    kind: r.kind as WorkOrderKind,
    repo: r.repo as string,
    issue: (r.issue as number | null) ?? null,
    prNumber: (r.pr_number as number | null) ?? null,
    prHead: (r.pr_head as string | null) ?? null,
    reviewRound: r.review_round as number,
    assignee: (r.assignee as string | null) ?? null,
    excludedAgents: parseExcludedAgents(r.excluded_agents),
    priority: r.priority as number,
    state: r.state as WorkOrderState,
    handoffNote: (r.handoff_note as string | null) ?? null,
    dropReason: (r.drop_reason as string | null) ?? null,
    parentOrderId: (r.parent_order_id as string | null) ?? null,
    claimedAt: (r.claimed_at as string | null) ?? null,
    doneAt: (r.done_at as string | null) ?? null,
    notBefore: (r.not_before as string | null) ?? null,
    claimReclaims: (r.claim_reclaims as number | undefined) ?? 0,
    credits: parseStoredCredits(r.credits),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

/** Ensures the `work_orders` table and queue indexes exist in an ANIMA SQLite database. */
export function ensureWorkOrdersSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS work_orders (
      order_id TEXT PRIMARY KEY,
      unique_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      repo TEXT NOT NULL,
      issue INTEGER,
      pr_number INTEGER,
      pr_head TEXT,
      review_round INTEGER NOT NULL DEFAULT 0,
      assignee TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      handoff_note TEXT,
      drop_reason TEXT,
      parent_order_id TEXT,
      claimed_at TEXT,
      done_at TEXT,
      not_before TEXT,
      claim_reclaims INTEGER NOT NULL DEFAULT 0,
      credits TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  // Idempotently evolve existing Slice 1/2 work_orders tables with Slice 3 columns.
  const cols = new Set(
    (db.query("PRAGMA table_info(work_orders)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!cols.has("parent_order_id")) db.run("ALTER TABLE work_orders ADD COLUMN parent_order_id TEXT");
  if (!cols.has("claimed_at")) db.run("ALTER TABLE work_orders ADD COLUMN claimed_at TEXT");
  if (!cols.has("done_at")) db.run("ALTER TABLE work_orders ADD COLUMN done_at TEXT");
  if (!cols.has("not_before")) db.run("ALTER TABLE work_orders ADD COLUMN not_before TEXT");
  if (!cols.has("claim_reclaims")) db.run("ALTER TABLE work_orders ADD COLUMN claim_reclaims INTEGER NOT NULL DEFAULT 0");
  // Which lane process holds a claim; NULL for a claim taken by hand (no heartbeat).
  if (!cols.has("claim_source")) db.run("ALTER TABLE work_orders ADD COLUMN claim_source TEXT");
  if (!cols.has("credits")) db.run("ALTER TABLE work_orders ADD COLUMN credits TEXT");
  if (!cols.has("excluded_agents")) db.run("ALTER TABLE work_orders ADD COLUMN excluded_agents TEXT");
  if (!cols.has("drop_reason")) {
    db.run("ALTER TABLE work_orders ADD COLUMN drop_reason TEXT");
    db.run(
      "UPDATE work_orders SET drop_reason = ? WHERE drop_reason IS NULL AND state = 'dropped' AND handoff_note LIKE 'dropped: handoff depth cap%'",
      [DROP_REASON_HANDOFF_DEPTH_CAP],
    );
  }
  // Enforce uniqueness only on active ('open' | 'claimed') orders so dropped/done orders
  // do not permanently wedge re-creation when an issue or PR later still needs work.
  db.run(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_active_key ON work_orders(unique_key) WHERE state IN ('open', 'claimed')",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_work_orders_queue ON work_orders(state, assignee, priority DESC, created_at ASC)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_work_orders_target ON work_orders(kind, repo, issue, pr_number, state)",
  );
}

export class WorkOrderQueue {
  private readonly now: () => number;

  private constructor(private readonly db: Database, options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    ensureWorkOrdersSchema(this.db);
  }

  static open(path: string = resolveWorkDbPath(), options: { now?: () => number } = {}): WorkOrderQueue {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path);
    db.run("PRAGMA busy_timeout = 500");
    if (path !== ":memory:") db.run("PRAGMA journal_mode = WAL");
    return new WorkOrderQueue(db, options);
  }

  static fromDatabase(db: Database, options: { now?: () => number } = {}): WorkOrderQueue {
    return new WorkOrderQueue(db, options);
  }

  close(): void {
    this.db.close();
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private getActiveByKey(uniqueKey: string): WorkOrder | null {
    const row = this.db
      .query("SELECT * FROM work_orders WHERE unique_key = ? AND state IN ('open', 'claimed') LIMIT 1")
      .get(uniqueKey) as Row | null;
    return row ? toWorkOrder(row) : null;
  }

  get(orderId: string): WorkOrder | null {
    const row = this.db.query("SELECT * FROM work_orders WHERE order_id = ?").get(orderId) as Row | null;
    return row ? toWorkOrder(row) : null;
  }

  hasActiveOrder(target: {
    kind: WorkOrderKind;
    repo: string;
    issue?: number | null;
    prNumber?: number | null;
    prHead?: string | null;
  }): boolean {
    if (typeof target.repo !== "string" || !REPO_RE.test(target.repo)) return false;
    const clauses = [
      "kind = ?",
      "lower(repo) = lower(?)",
      "state IN ('open', 'claimed')",
    ];
    const params: Array<string | number> = [target.kind, target.repo];
    if (target.kind === "implement") {
      if (target.issue === undefined || target.issue === null) return false;
      clauses.push("issue = ?");
      params.push(target.issue);
    } else {
      if (target.prNumber === undefined || target.prNumber === null) return false;
      clauses.push("pr_number = ?");
      params.push(target.prNumber);
      const head = normalizeOptionalHead(target.prHead);
      if (head !== null) {
        clauses.push("lower(pr_head) = ?");
        params.push(head);
      }
    }
    const row = this.db.query(`SELECT 1 FROM work_orders WHERE ${clauses.join(" AND ")} LIMIT 1`).get(...params);
    return row !== null;
  }

  /**
   * The resolve-review attempts on this pull request that are over: orders that finished, and continuation chains
   * that ran out. `latestAt` is when the last of them ended, and `droppedOnHead` reports whether a continuation-capped
   * order already ended on `target.prHead`.
   */
  resolveReviewRounds(target: { repo: string; prNumber: number; prHead?: string | null }): {
    count: number;
    latestAt: string | null;
    droppedOnHead: boolean;
  } {
    if (typeof target.repo !== "string" || !REPO_RE.test(target.repo)) {
      return { count: 0, latestAt: null, droppedOnHead: false };
    }
    const row = this.db.query(
      `SELECT COUNT(*) AS count, MAX(COALESCE(done_at, updated_at)) AS at FROM work_orders
       WHERE kind = 'resolve-review' AND lower(repo) = lower(?) AND pr_number = ?
         AND (state = 'done' OR (state = 'dropped' AND drop_reason = ?))`,
    ).get(target.repo, target.prNumber, DROP_REASON_HANDOFF_DEPTH_CAP) as { count: number; at: string | null };
    const head = normalizeOptionalHead(target.prHead);
    const droppedRow = head === null
      ? null
      : this.db.query(
          `SELECT 1 FROM work_orders
           WHERE kind = 'resolve-review' AND lower(repo) = lower(?) AND pr_number = ? AND lower(pr_head) = ?
             AND state = 'dropped' AND drop_reason = ?
           LIMIT 1`,
        ).get(target.repo, target.prNumber, head, DROP_REASON_HANDOFF_DEPTH_CAP);
    return { count: row.count, latestAt: row.at, droppedOnHead: droppedRow !== null };
  }

  /**
   * Finished resolve-review rounds of one pull request, per agent (lower-case name). An order that ran out of time and
   * was continued is not a round; one that finished, or whose continuation chain hit its cap, is.
   */
  resolveReviewRoundsByAgent(target: { repo: string; prNumber: number }): Record<string, number> {
    if (typeof target.repo !== "string" || !REPO_RE.test(target.repo)) return {};
    const rows = this.db.query(
      `SELECT lower(assignee) AS agent, COUNT(*) AS count FROM work_orders
       WHERE kind = 'resolve-review' AND lower(repo) = lower(?) AND pr_number = ? AND assignee IS NOT NULL
         AND (state = 'done' OR (state = 'dropped' AND drop_reason = ?))
       GROUP BY lower(assignee)`,
    ).all(target.repo, target.prNumber, DROP_REASON_HANDOFF_DEPTH_CAP) as Array<{ agent: string; count: number }>;
    return Object.fromEntries(rows.map((r) => [r.agent, r.count]));
  }

  /**
   * Reviewers whose automatic retry chain on this head is spent: a review order for that reviewer and head was
   * dropped after a transient failure at the retry cap (`REVIEW_RETRY_MAX_ROUND`), so the scanner must not recreate
   * a fresh order and restart the cycle.
   */
  reviewRetriesExhaustedByAgent(target: { repo: string; prNumber: number; prHead?: string | null }): Set<string> {
    if (typeof target.repo !== "string" || !REPO_RE.test(target.repo)) return new Set();
    const head = normalizeOptionalHead(target.prHead);
    if (head === null || !Number.isSafeInteger(target.prNumber) || target.prNumber <= 0) return new Set();
    const rows = this.db.query(
      `SELECT DISTINCT lower(assignee) AS agent FROM work_orders
       WHERE kind = 'review' AND lower(repo) = lower(?) AND pr_number = ? AND lower(pr_head) = ?
         AND assignee IS NOT NULL AND state = 'dropped' AND handoff_note LIKE 'dropped: retry after%'
         AND review_round >= ?`,
    ).all(target.repo, target.prNumber, head, REVIEW_RETRY_MAX_ROUND) as Array<{ agent: string }>;
    return new Set(rows.map((r) => r.agent));
  }

  /**
   * The next review round for a pull request: one more than the highest round any resolve-review order on it used.
   * The PR check loop (#1135) keys each check order by this round so the next check is a fresh order at the queue tail.
   */
  nextResolveRound(target: { repo: string; prNumber: number }): number {
    if (typeof target.repo !== "string" || !REPO_RE.test(target.repo)) return 1;
    const row = this.db.query(
      `SELECT COALESCE(MAX(review_round), 0) AS max_round FROM work_orders
       WHERE kind = 'resolve-review' AND lower(repo) = lower(?) AND pr_number = ?`,
    ).get(target.repo, target.prNumber) as { max_round: number } | null;
    return (row?.max_round ?? 0) + 1;
  }

  list(filter: ListWorkOrdersFilter = {}): WorkOrder[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.assignee !== undefined) {
      if (filter.assignee === null) {
        clauses.push("assignee IS NULL");
      } else {
        clauses.push("lower(assignee) = lower(?)");
        params.push(filter.assignee.trim());
      }
    }
    if (filter.state !== undefined) {
      const states = Array.isArray(filter.state) ? filter.state : [filter.state];
      if (states.length === 0) return [];
      for (const s of states) {
        if (!VALID_STATES.has(s)) throw new RangeError(`invalid work order state: ${String(s)}`);
      }
      clauses.push(`state IN (${states.map(() => "?").join(", ")})`);
      params.push(...states);
    }
    if (filter.kind !== undefined) {
      if (!VALID_KINDS.has(filter.kind)) throw new RangeError(`invalid work order kind: ${String(filter.kind)}`);
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.lane !== undefined) {
      const lane = laneKindsSql(assertLane(filter.lane));
      clauses.push(lane.sql);
      params.push(...lane.params);
    }
    if (filter.repo !== undefined) {
      clauses.push("lower(repo) = lower(?)");
      params.push(filter.repo);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM work_orders ${where} ORDER BY priority DESC, created_at ASC, rowid ASC`)
      .all(...params) as Row[];
    return rows.map(toWorkOrder);
  }

  /** Idempotently enqueue an active work order keyed by `(kind, issue/PR, prHead, reviewRound)`. */
  enqueue(input: EnqueueWorkOrderInput): EnqueueWorkOrderResult {
    const norm = normalizeEnqueueInput(input);
    return this.db.transaction((): EnqueueWorkOrderResult => {
      const existing = this.getActiveByKey(norm.uniqueKey);
      if (existing) return { created: false, order: existing };
      // The PR check loop keeps exactly one active check order per pull request, whatever its head or round: a scan
      // and a runner settling a check at once cannot leave two active check orders for one PR (#1135).
      if (norm.kind === "resolve-review" && norm.prNumber !== null) {
        const active = this.db.query(
          `SELECT * FROM work_orders
           WHERE kind = 'resolve-review' AND lower(repo) = lower(?) AND pr_number = ? AND state IN ('open', 'claimed')
           LIMIT 1`,
        ).get(norm.repo, norm.prNumber) as Row | null;
        if (active) return { created: false, order: toWorkOrder(active) };
      }
      const orderId = createWorkOpaqueId("ord_");
      const ts = this.stamp();
      this.db.run(
        `INSERT INTO work_orders (
          order_id, unique_key, kind, repo, issue, pr_number, pr_head,
          review_round, assignee, excluded_agents, priority, state, handoff_note, not_before, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
        [
          orderId, norm.uniqueKey, norm.kind, norm.repo, norm.issue, norm.prNumber, norm.prHead,
          norm.reviewRound, norm.assignee, serializeExcludedAgents(norm.excludedAgents),
          norm.priority, norm.handoffNote, norm.notBefore, ts, ts,
        ],
      );
      return { created: true, order: this.get(orderId)! };
    }).immediate();
  }

  /**
   * Atomically claim one specific open order if unassigned or assigned to `agent`. When `lane` is given, an order of
   * another lane is refused with `wrong-lane` and left untouched; without a lane the explicit id is trusted.
   */
  claim(orderId: string, agent: string, lane?: WorkOrderLane): ClaimWorkOrderResult {
    const claimant = normalizeRequiredAgent(agent);
    const wantedLane = lane === undefined ? undefined : assertLane(lane);
    return this.db.transaction((): ClaimWorkOrderResult => {
      const existing = this.get(orderId);
      if (!existing) return { ok: false, reason: "not-found" };
      if (wantedLane !== undefined && laneOfKind(existing.kind) !== wantedLane) {
        return { ok: false, reason: "wrong-lane", order: existing };
      }
      if (existing.state !== "open") return { ok: false, reason: "not-open", order: existing };
      if (existing.excludedAgents.includes(claimant.toLowerCase())) {
        return { ok: false, reason: "excluded-author", order: existing };
      }
      if (existing.assignee !== null && existing.assignee.toLowerCase() !== claimant.toLowerCase()) {
        return { ok: false, reason: "assigned-to-other", order: existing };
      }
      const ts = this.stamp();
      const res = this.db.run(
        `UPDATE work_orders
         SET state = 'claimed', assignee = ?, claimed_at = ?, updated_at = ?, claim_source = NULL
         WHERE order_id = ? AND state = 'open' AND (assignee IS NULL OR lower(assignee) = lower(?))`,
        [claimant, ts, ts, orderId, claimant],
      );
      if (res.changes === 0) {
        const latest = this.get(orderId);
        return latest
          ? { ok: false, reason: latest.state === "open" ? "assigned-to-other" : "not-open", order: latest }
          : { ok: false, reason: "not-found" };
      }
      return { ok: true, order: this.get(orderId)! };
    }).immediate();
  }

  /**
   * Atomically claim the next open order pullable by `agent`, preferring orders already
   * assigned to `agent` over unassigned (`assignee IS NULL`) orders, then by
   * `priority DESC, created_at ASC, rowid ASC`. Only orders whose kind belongs to `lane` are considered; the lane
   * defaults to `work` so a caller that names no lane can never be handed a review order (#935).
   */
  pullAndClaim(
    agent: string,
    lane: WorkOrderLane = "work",
    source?: string,
    opts?: { repos?: readonly string[] },
  ): WorkOrder | null {
    const claimant = normalizeRequiredAgent(agent);
    const kinds = laneKindsSql(assertLane(lane));
    let repoClause = "";
    let repoParams: string[] = [];
    if (opts?.repos !== undefined) {
      const allowed = opts.repos.map((r) => r.trim().toLowerCase()).filter(Boolean);
      if (allowed.length === 0) return null;
      repoClause = ` AND lower(repo) IN (${allowed.map(() => "?").join(", ")})`;
      repoParams = allowed;
    }
    return this.db.transaction((): WorkOrder | null => {
      const due = this.stamp();
      const candidate = this.db
        .query(
          `SELECT * FROM work_orders
           WHERE state = 'open'
             AND (not_before IS NULL OR not_before <= ?)
             AND (assignee IS NULL OR lower(assignee) = lower(?))
             AND ${NOT_EXCLUDED_SQL}
             AND ${kinds.sql}${repoClause}
           ORDER BY
             CASE WHEN lower(assignee) = lower(?) THEN 0 ELSE 1 END ASC,
             priority DESC,
             created_at ASC,
             rowid ASC
           LIMIT 1`,
        )
        .get(due, claimant, claimant, claimant, ...kinds.params, ...repoParams, claimant) as Row | null;
      if (!candidate) return null;
      const orderId = candidate.order_id as string;
      const pullTs = this.stamp();
      const res = this.db.run(
        `UPDATE work_orders
         SET state = 'claimed', assignee = ?, claimed_at = ?, updated_at = ?, claim_source = ?
         WHERE order_id = ?
           AND state = 'open'
           AND (assignee IS NULL OR lower(assignee) = lower(?))
           AND ${NOT_EXCLUDED_SQL}`,
        [claimant, pullTs, pullTs, source ?? null, orderId, claimant, claimant, claimant],
      );
      return res.changes > 0 ? this.get(orderId) : null;
    }).immediate();
  }

  /** Mark a claimed order `done` (e.g., PR opened for `implement`, fix pushed for `resolve-review`). */
  complete(
    orderId: string,
    agent: string,
    opts: { prNumber?: number; prHead?: string; credits?: WorkOrderCredits } = {},
  ): CompleteWorkOrderResult {
    const actor = normalizeRequiredAgent(agent);
    const prNumber = opts.prNumber !== undefined ? assertPositiveInt(opts.prNumber, "prNumber") : undefined;
    const prHead = opts.prHead !== undefined ? normalizeOptionalHead(opts.prHead) : undefined;
    const credits = normalizeOrderCredits(opts.credits);
    return this.db.transaction((): CompleteWorkOrderResult => {
      const existing = this.get(orderId);
      if (!existing) return { ok: false, reason: "not-found" };
      if (existing.state !== "claimed") return { ok: false, reason: "not-claimed", order: existing };
      if (!existing.assignee || existing.assignee.toLowerCase() !== actor.toLowerCase()) {
        return { ok: false, reason: "wrong-assignee", order: existing };
      }
      const ts = this.stamp();
      this.db.run(
        `UPDATE work_orders
         SET state = 'done',
             pr_number = COALESCE(?, pr_number),
             pr_head = COALESCE(?, pr_head),
             credits = COALESCE(?, credits),
             done_at = ?,
             updated_at = ?
         WHERE order_id = ? AND state = 'claimed'`,
        [prNumber ?? null, prHead ?? null, credits, ts, ts, orderId],
      );
      return { ok: true, order: this.get(orderId)! };
    }).immediate();
  }

  private walkChainToRoot(orderId: string): { root: WorkOrder | null; depth: number } {
    const visited = new Set<string>();
    let current = this.get(orderId);
    if (!current) return { root: null, depth: 0 };
    let depth = 0;
    while (current.parentOrderId && !visited.has(current.orderId)) {
      visited.add(current.orderId);
      const parent = this.get(current.parentOrderId);
      if (!parent) break;
      depth += 1;
      current = parent;
    }
    return { root: current, depth };
  }

  /** Returns the root ancestor order of a handoff chain (or the order itself if unparented). */
  rootOrder(orderId: string): WorkOrder | null {
    return this.walkChainToRoot(orderId).root;
  }

  /** Counts ancestor handoffs via `parent_order_id` (`0` for root orders). */
  handoffDepth(orderId: string): number {
    return this.walkChainToRoot(orderId).depth;
  }

  /** Refreshes `claimed_at` while an agent actively works a claimed order so scans do not reclaim it mid-session. */
  renewClaim(orderId: string, agent: string, source?: string): boolean {
    const actor = normalizeRequiredAgent(agent);
    const ts = this.stamp();
    const res = this.db.run(
      `UPDATE work_orders
       SET claimed_at = ?, updated_at = ?
       WHERE order_id = ? AND state = 'claimed' AND lower(assignee) = lower(?)
         AND (? IS NULL OR claim_source = ?)`,
      [ts, ts, orderId, actor, source ?? null, source ?? null],
    );
    return res.changes > 0;
  }

  /** The lane process the order's latest claim belongs to; null when it was released or claimed by hand. */
  claimSource(orderId: string): string | null {
    const row = this.db.query("SELECT claim_source FROM work_orders WHERE order_id = ?").get(orderId) as
      | { claim_source: string | null }
      | null;
    return row?.claim_source ?? null;
  }

  /**
   * Drop an unfinished claimed order and atomically create a fresh `open` continuation order
   * carrying the handoff note (#917: stopped attempts never resume in place).
   * Defaults `nextAssignee` to the handing-off agent and caps handoff chains at `maxDepth`
   * (`DEFAULT_MAX_HANDOFF_DEPTH = 5`), dropping without a continuation order once the cap is reached.
   */
  handoff(
    orderId: string,
    agent: string,
    note: string,
    opts: { nextAssignee?: string | null; maxDepth?: number; credits?: WorkOrderCredits } = {},
  ): HandoffWorkOrderResult {
    const actor = normalizeRequiredAgent(agent);
    const nextAssignee = opts.nextAssignee === undefined ? actor : normalizeOptionalAssignee(opts.nextAssignee);
    const maxDepth = opts.maxDepth ?? DEFAULT_MAX_HANDOFF_DEPTH;
    if (maxDepth !== Infinity && (!Number.isSafeInteger(maxDepth) || maxDepth < 1)) {
      throw new RangeError("maxDepth must be a positive integer or Infinity");
    }
    const cleanNote = normalizeOptionalHandoff(note);
    if (!cleanNote) throw new RangeError("handoff note must be non-empty");
    const credits = normalizeOrderCredits(opts.credits);
    return this.db.transaction((): HandoffWorkOrderResult => {
      const existing = this.get(orderId);
      if (!existing) return { ok: false, reason: "not-found" };
      if (existing.state !== "claimed") return { ok: false, reason: "not-claimed", order: existing };
      if (!existing.assignee || existing.assignee.toLowerCase() !== actor.toLowerCase()) {
        return { ok: false, reason: "wrong-assignee", order: existing };
      }
      const ts = this.stamp();
      if (this.handoffDepth(existing.orderId) >= maxDepth) {
        const cappedNote =
          normalizeOptionalHandoff(`dropped: handoff depth cap (${maxDepth}) reached: ${cleanNote}`) ?? cleanNote;
        this.db.run(
          `UPDATE work_orders
           SET state = 'dropped',
               handoff_note = ?,
               drop_reason = ?,
               credits = COALESCE(?, credits),
               updated_at = ?
           WHERE order_id = ? AND state = 'claimed'`,
          [cappedNote, DROP_REASON_HANDOFF_DEPTH_CAP, credits, ts, orderId],
        );
        return { ok: false, reason: "depth-cap-reached", order: this.get(orderId)! };
      }
      this.db.run(
        `UPDATE work_orders
         SET state = 'dropped',
             handoff_note = ?,
             credits = COALESCE(?, credits),
             updated_at = ?
         WHERE order_id = ? AND state = 'claimed'`,
        [cleanNote, credits, ts, orderId],
      );

      // Derive the next round from all historical orders on the same target so the new order gets a fresh unique key.
      const maxRow = (
        existing.kind === "implement"
          ? this.db
              .query(
                `SELECT COALESCE(MAX(review_round), 0) AS max_round
                 FROM work_orders WHERE kind = ? AND lower(repo) = lower(?) AND issue = ?`,
              )
              .get(existing.kind, existing.repo, existing.issue)
          : this.db
              .query(
                `SELECT COALESCE(MAX(review_round), 0) AS max_round
                 FROM work_orders WHERE kind = ? AND lower(repo) = lower(?) AND pr_number = ? AND lower(COALESCE(pr_head, '-')) = ?`,
              )
              .get(existing.kind, existing.repo, existing.prNumber, existing.prHead?.toLowerCase() ?? "-")
      ) as { max_round: number } | null;
      const nextRound = Math.max(existing.reviewRound, maxRow?.max_round ?? 0) + 1;
      const nextKey = orderUniqueKey({
        kind: existing.kind,
        repo: existing.repo,
        issue: existing.issue,
        prNumber: existing.prNumber,
        prHead: existing.prHead,
        reviewRound: nextRound,
        assignee: nextAssignee,
      });
      const nextId = createWorkOpaqueId("ord_");
      this.db.run(
        `INSERT INTO work_orders (
          order_id, unique_key, kind, repo, issue, pr_number, pr_head,
          review_round, assignee, excluded_agents, priority, state, handoff_note, parent_order_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
        [
          nextId, nextKey, existing.kind, existing.repo, existing.issue, existing.prNumber,
          existing.prHead, nextRound, nextAssignee, serializeExcludedAgents(existing.excludedAgents),
          existing.priority, cleanNote, existing.orderId, ts, ts,
        ],
      );
      return { ok: true, previous: this.get(orderId)!, next: this.get(nextId)! };
    }).immediate();
  }

  /**
   * Returns to `open` the claims of a lane process other than `current` that nothing has renewed for `olderThanMs`:
   * that process is gone (restart, crash), so its sessions will never settle. The assignee is kept and no reclaim is
   * counted, since the order did not fail. Claims taken by hand carry no source and are left to the stale-claim rule.
   */
  releaseOrphanedLaneClaims(current: string, olderThanMs: number): number {
    const cutoff = new Date(this.now() - olderThanMs).toISOString();
    return this.db.run(
      `UPDATE work_orders
       SET state = 'open', claimed_at = NULL, claim_source = NULL, updated_at = ?
       WHERE state = 'claimed' AND claim_source IS NOT NULL AND claim_source != ? AND claimed_at < ?`,
      [this.stamp(), current, cutoff],
    ).changes;
  }

  /**
   * Release a stale claimed order back to `open` (preserving assignee) on its first timeout,
   * or drop it if it has already timed out once (#917).
   */
  releaseStaleClaim(orderId: string, reason = "stale claim timed out"): ReleaseStaleClaimResult {
    const cleanReason = normalizeOptionalHandoff(reason) ?? "stale claim timed out";
    return this.db.transaction((): ReleaseStaleClaimResult => {
      const existing = this.get(orderId);
      if (!existing) return { ok: false, reason: "not-found" };
      if (existing.state !== "claimed") return { ok: false, reason: "not-claimed", order: existing };
      const ts = this.stamp();
      if (existing.claimReclaims === 0) {
        this.db.run(
          `UPDATE work_orders
           SET state = 'open',
               claimed_at = NULL,
               claim_reclaims = claim_reclaims + 1,
               handoff_note = COALESCE(handoff_note, ?),
               updated_at = ?
           WHERE order_id = ? AND state = 'claimed'`,
          [cleanReason, ts, orderId],
        );
        return { ok: true, action: "requeued", order: this.get(orderId)! };
      }
      const dropNote = normalizeOptionalHandoff(`dropped: ${cleanReason}`) ?? cleanReason;
      this.db.run(
        `UPDATE work_orders
         SET state = 'dropped',
             handoff_note = ?,
             updated_at = ?
         WHERE order_id = ? AND state = 'claimed'`,
        [dropNote, ts, orderId],
      );
      return { ok: true, action: "dropped", order: this.get(orderId)! };
    }).immediate();
  }

  /** Update `excludedAgents` on an open unassigned order (e.g., excluding reviewers who already reviewed this PR head). */
  setExcludedAgents(orderId: string, excludedAgents: readonly string[]): WorkOrder | null {
    const normalized = normalizeExcludedAgents(excludedAgents);
    const serialized = serializeExcludedAgents(normalized);
    return this.db.transaction((): WorkOrder | null => {
      const existing = this.get(orderId);
      if (!existing || existing.state !== "open" || existing.assignee !== null) return null;
      if (existing.excludedAgents.length === normalized.length && existing.excludedAgents.every((a, i) => a === normalized[i])) {
        return existing;
      }
      this.db.run(
        "UPDATE work_orders SET excluded_agents = ?, updated_at = ? WHERE order_id = ? AND state = 'open' AND assignee IS NULL",
        [serialized, this.stamp(), orderId],
      );
      return this.get(orderId);
    }).immediate();
  }

  /** Drop an open or claimed order (for example when its issue closed or assignee was removed). */
  drop(orderId: string, note?: string, opts: { credits?: WorkOrderCredits } = {}): DropWorkOrderResult {
    const cleanNote = normalizeOptionalHandoff(note);
    const credits = normalizeOrderCredits(opts.credits);
    return this.db.transaction((): DropWorkOrderResult => {
      const existing = this.get(orderId);
      if (!existing) return { ok: false, reason: "not-found" };
      if (existing.state === "done" || existing.state === "dropped") {
        return { ok: false, reason: "already-terminal", order: existing };
      }
      this.db.run(
        `UPDATE work_orders
         SET state = 'dropped',
             handoff_note = COALESCE(?, handoff_note),
             credits = COALESCE(?, credits),
             updated_at = ?
         WHERE order_id = ? AND state IN ('open', 'claimed')`,
        [cleanNote, credits, this.stamp(), orderId],
      );
      return { ok: true, order: this.get(orderId)! };
    }).immediate();
  }

  /** Idempotently records credits on an order without changing its state. */
  recordCredits(orderId: string, credits: WorkOrderCredits): WorkOrder | null {
    const normalized = normalizeOrderCredits(credits);
    if (normalized === null) {
      throw new RangeError("credits must be a non-negative finite number or 'unreported'");
    }
    return this.db.transaction((): WorkOrder | null => {
      const existing = this.get(orderId);
      if (!existing) return null;
      this.db.run(
        `UPDATE work_orders
         SET credits = COALESCE(credits, ?),
             updated_at = CASE WHEN credits IS NULL THEN ? ELSE updated_at END
         WHERE order_id = ?`,
        [normalized, this.stamp(), orderId],
      );
      return this.get(orderId);
    }).immediate();
  }

  /**
   * Returns true when the legacy `works` table in the same database still holds a live
   * (non-accepted, non-blocked) work for `(repo, issue)`, ensuring dual-lane scans never
   * create a second owner (#917).
   */
  hasLiveLegacyWork(repo: string, issue: number): boolean {
    if (typeof repo !== "string" || !REPO_RE.test(repo) || !Number.isSafeInteger(issue) || issue < 1) {
      return false;
    }
    const hasWorksTable = this.db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'works' LIMIT 1")
      .get();
    if (!hasWorksTable) return false;
    const row = this.db
      .query(
        `SELECT 1 FROM works
         WHERE lower(repo) = lower(?) AND issue = ? AND state NOT IN ('accepted', 'blocked')
         LIMIT 1`,
      )
      .get(repo, issue);
    return row !== null;
  }

  /** Summarizes queue state counts, stale-claim reclaims, and deepest active handoff chain. */
  stats(): WorkOrderStats {
    const rows = this.db
      .query("SELECT state, COUNT(*) AS n, COALESCE(SUM(claim_reclaims), 0) AS reclaims FROM work_orders GROUP BY state")
      .all() as Array<{ state: WorkOrderState; n: number; reclaims: number }>;
    const counts: Record<WorkOrderState, number> = { open: 0, claimed: 0, done: 0, dropped: 0 };
    let total = 0;
    let reclaimsTotal = 0;
    for (const r of rows) {
      if (r.state in counts) counts[r.state] = r.n;
      total += r.n;
      reclaimsTotal += r.reclaims ?? 0;
    }
    const oldest = this.db
      .query("SELECT MIN(created_at) AS ts FROM work_orders WHERE state IN ('open', 'claimed')")
      .get() as { ts: string | null } | null;
    const emptyBucket = (): WorkOrderLaneStats => ({
      total: 0,
      counts: { open: 0, claimed: 0, done: 0, dropped: 0 },
      oldestActiveAt: null,
      oldestOpenAt: null,
    });
    const lanes: Record<WorkOrderLane, WorkOrderLaneStats> = {
      work: emptyBucket(),
      review: emptyBucket(),
    };
    const kinds: Record<WorkOrderKind, WorkOrderLaneStats> = {
      implement: emptyBucket(),
      "resolve-review": emptyBucket(),
      review: emptyBucket(),
    };
    const kindRows = this.db
      .query(
        `SELECT kind, state, COUNT(*) AS n,
                MIN(CASE WHEN state IN ('open', 'claimed') THEN created_at END) AS oldest,
                MIN(CASE WHEN state = 'open' THEN created_at END) AS oldest_open
         FROM work_orders GROUP BY kind, state`,
      )
      .all() as Array<{ kind: WorkOrderKind; state: WorkOrderState; n: number; oldest: string | null; oldest_open: string | null }>;
    for (const r of kindRows) {
      if (!VALID_KINDS.has(r.kind) || !(r.state in lanes.work.counts)) continue;
      for (const bucket of [lanes[laneOfKind(r.kind)], kinds[r.kind]]) {
        bucket.counts[r.state] += r.n;
        bucket.total += r.n;
        if (r.oldest !== null && (bucket.oldestActiveAt === null || r.oldest < bucket.oldestActiveAt)) {
          bucket.oldestActiveAt = r.oldest;
        }
        if (r.oldest_open !== null && (bucket.oldestOpenAt === null || r.oldest_open < bucket.oldestOpenAt)) {
          bucket.oldestOpenAt = r.oldest_open;
        }
      }
    }
    const depthRow = this.db
      .query(
        `WITH RECURSIVE active_chain(order_id, parent_order_id, depth, path) AS (
           SELECT order_id, parent_order_id, 0, ',' || order_id || ','
           FROM work_orders
           WHERE state IN ('open', 'claimed') AND parent_order_id IS NOT NULL
           UNION ALL
           SELECT ac.order_id, p.parent_order_id, ac.depth + 1, ac.path || p.order_id || ','
           FROM active_chain ac
           JOIN work_orders p ON p.order_id = ac.parent_order_id
           WHERE ac.parent_order_id IS NOT NULL
             AND instr(ac.path, ',' || p.order_id || ',') = 0
         )
         SELECT COALESCE(MAX(depth), 0) AS max_depth FROM active_chain`,
      )
      .get() as { max_depth: number } | null;
    return {
      total,
      counts,
      reclaimsTotal,
      maxHandoffDepth: depthRow?.max_depth ?? 0,
      oldestActiveAt: oldest?.ts ?? null,
      lanes,
      kinds,
    };
  }
}
