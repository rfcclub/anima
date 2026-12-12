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
  priority: number;
  state: WorkOrderState;
  handoffNote: string | null;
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
  priority?: number;
  handoffNote?: string | null;
}

export interface EnqueueWorkOrderResult {
  created: boolean;
  order: WorkOrder;
}

export type ClaimWorkOrderResult =
  | { ok: true; order: WorkOrder }
  | { ok: false; reason: "not-found" | "not-open" | "assigned-to-other"; order?: WorkOrder };

export type CompleteWorkOrderResult =
  | { ok: true; order: WorkOrder }
  | { ok: false; reason: "not-found" | "not-claimed" | "wrong-assignee"; order?: WorkOrder };

export type HandoffWorkOrderResult =
  | { ok: true; previous: WorkOrder; next: WorkOrder }
  | { ok: false; reason: "not-found" | "not-claimed" | "wrong-assignee"; order?: WorkOrder };

export type DropWorkOrderResult =
  | { ok: true; order: WorkOrder }
  | { ok: false; reason: "not-found" | "already-terminal"; order?: WorkOrder };

export interface ListWorkOrdersFilter {
  assignee?: string | null;
  state?: WorkOrderState | WorkOrderState[];
  kind?: WorkOrderKind;
  repo?: string;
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

function normalizeOptionalHandoff(note: string | null | undefined): string | null {
  if (note === undefined || note === null) return null;
  const trimmed = note.trim();
  if (!trimmed) return null;
  if (trimmed.length > HANDOFF_MAX_CHARS) {
    throw new RangeError(`handoffNote exceeds ${HANDOFF_MAX_CHARS} characters`);
  }
  return trimmed;
}

function normalizeOrderInput(input: EnqueueWorkOrderInput): {
  kind: WorkOrderKind;
  repo: string;
  issue: number | null;
  prNumber: number | null;
  prHead: string | null;
  reviewRound: number;
  assignee: string | null;
  priority: number;
  handoffNote: string | null;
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
  const handoffNote = normalizeOptionalHandoff(input.handoffNote);
  const uniqueKey = orderUniqueKey({
    kind: input.kind,
    repo: input.repo,
    issue,
    prNumber,
    prHead,
    reviewRound,
  });
  return {
    kind: input.kind,
    repo: input.repo,
    issue,
    prNumber,
    prHead,
    reviewRound,
    assignee,
    priority,
    handoffNote,
    uniqueKey,
  };
}

/**
 * Deterministic deduplication key per `(kind, issue or PR, PR head, review round)` (#917).
 * Guarantees a periodic scan never creates the same order twice.
 */
export function orderUniqueKey(input: {
  kind: WorkOrderKind;
  repo: string;
  issue?: number | null;
  prNumber?: number | null;
  prHead?: string | null;
  reviewRound?: number;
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
  return `${input.kind}:${repo}:${target}:${head}:${round}`;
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
    priority: r.priority as number,
    state: r.state as WorkOrderState,
    handoffNote: (r.handoff_note as string | null) ?? null,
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
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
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
    const norm = normalizeOrderInput(input);
    return this.db.transaction((): EnqueueWorkOrderResult => {
      const existing = this.getActiveByKey(norm.uniqueKey);
      if (existing) return { created: false, order: existing };
      const orderId = createWorkOpaqueId("ord_");
      const ts = this.stamp();
      this.db.run(
        `INSERT INTO work_orders (
          order_id, unique_key, kind, repo, issue, pr_number, pr_head,
          review_round, assignee, priority, state, handoff_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
        [
          orderId, norm.uniqueKey, norm.kind, norm.repo, norm.issue, norm.prNumber, norm.prHead,
          norm.reviewRound, norm.assignee, norm.priority, norm.handoffNote, ts, ts,
        ],
      );
      return { created: true, order: this.get(orderId)! };
    }).immediate();
  }

  /** Atomically claim one specific open order if unassigned or assigned to `agent`. */
  claim(orderId: string, agent: string): ClaimWorkOrderResult {
    const claimant = normalizeRequiredAgent(agent);
    return this.db.transaction((): ClaimWorkOrderResult => {
      const existing = this.get(orderId);
      if (!existing) return { ok: false, reason: "not-found" };
      if (existing.state !== "open") return { ok: false, reason: "not-open", order: existing };
      if (existing.assignee !== null && existing.assignee.toLowerCase() !== claimant.toLowerCase()) {
        return { ok: false, reason: "assigned-to-other", order: existing };
      }
      const res = this.db.run(
        `UPDATE work_orders
         SET state = 'claimed', assignee = ?, updated_at = ?
         WHERE order_id = ? AND state = 'open' AND (assignee IS NULL OR lower(assignee) = lower(?))`,
        [claimant, this.stamp(), orderId, claimant],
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
   * `priority DESC, created_at ASC, rowid ASC`.
   */
  pullAndClaim(agent: string): WorkOrder | null {
    const claimant = normalizeRequiredAgent(agent);
    return this.db.transaction((): WorkOrder | null => {
      const candidate = this.db
        .query(
          `SELECT * FROM work_orders
           WHERE state = 'open' AND (assignee IS NULL OR lower(assignee) = lower(?))
           ORDER BY
             CASE WHEN lower(assignee) = lower(?) THEN 0 ELSE 1 END ASC,
             priority DESC,
             created_at ASC,
             rowid ASC
           LIMIT 1`,
        )
        .get(claimant, claimant) as Row | null;
      if (!candidate) return null;
      const orderId = candidate.order_id as string;
      const res = this.db.run(
        `UPDATE work_orders
         SET state = 'claimed', assignee = ?, updated_at = ?
         WHERE order_id = ? AND state = 'open' AND (assignee IS NULL OR lower(assignee) = lower(?))`,
        [claimant, this.stamp(), orderId, claimant],
      );
      return res.changes > 0 ? this.get(orderId) : null;
    }).immediate();
  }

  /** Mark a claimed order `done` (e.g., PR opened for `implement`, fix pushed for `resolve-review`). */
  complete(
    orderId: string,
    agent: string,
    opts: { prNumber?: number; prHead?: string } = {},
  ): CompleteWorkOrderResult {
    const actor = normalizeRequiredAgent(agent);
    const prNumber = opts.prNumber !== undefined ? assertPositiveInt(opts.prNumber, "prNumber") : undefined;
    const prHead = opts.prHead !== undefined ? normalizeOptionalHead(opts.prHead) : undefined;
    return this.db.transaction((): CompleteWorkOrderResult => {
      const existing = this.get(orderId);
      if (!existing) return { ok: false, reason: "not-found" };
      if (existing.state !== "claimed") return { ok: false, reason: "not-claimed", order: existing };
      if (!existing.assignee || existing.assignee.toLowerCase() !== actor.toLowerCase()) {
        return { ok: false, reason: "wrong-assignee", order: existing };
      }
      this.db.run(
        `UPDATE work_orders
         SET state = 'done',
             pr_number = COALESCE(?, pr_number),
             pr_head = COALESCE(?, pr_head),
             updated_at = ?
         WHERE order_id = ? AND state = 'claimed'`,
        [prNumber ?? null, prHead ?? null, this.stamp(), orderId],
      );
      return { ok: true, order: this.get(orderId)! };
    }).immediate();
  }

  /**
   * Drop an unfinished claimed order and atomically create a fresh `open` continuation order
   * carrying the handoff note (#917: stopped attempts never resume in place).
   * Defaults `nextAssignee` to the handing-off agent; passing `null` releases to unassigned.
   */
  handoff(
    orderId: string,
    agent: string,
    note: string,
    opts: { nextAssignee?: string | null } = {},
  ): HandoffWorkOrderResult {
    const actor = normalizeRequiredAgent(agent);
    const nextAssignee = opts.nextAssignee === undefined ? actor : normalizeOptionalAssignee(opts.nextAssignee);
    const cleanNote = normalizeOptionalHandoff(note);
    if (!cleanNote) throw new RangeError("handoff note must be non-empty");
    return this.db.transaction((): HandoffWorkOrderResult => {
      const existing = this.get(orderId);
      if (!existing) return { ok: false, reason: "not-found" };
      if (existing.state !== "claimed") return { ok: false, reason: "not-claimed", order: existing };
      if (!existing.assignee || existing.assignee.toLowerCase() !== actor.toLowerCase()) {
        return { ok: false, reason: "wrong-assignee", order: existing };
      }
      const ts = this.stamp();
      this.db.run(
        `UPDATE work_orders
         SET state = 'dropped', handoff_note = ?, updated_at = ?
         WHERE order_id = ? AND state = 'claimed'`,
        [cleanNote, ts, orderId],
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
      });
      const nextId = createWorkOpaqueId("ord_");
      this.db.run(
        `INSERT INTO work_orders (
          order_id, unique_key, kind, repo, issue, pr_number, pr_head,
          review_round, assignee, priority, state, handoff_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
        [
          nextId, nextKey, existing.kind, existing.repo, existing.issue, existing.prNumber,
          existing.prHead, nextRound, nextAssignee, existing.priority, cleanNote, ts, ts,
        ],
      );
      return { ok: true, previous: this.get(orderId)!, next: this.get(nextId)! };
    }).immediate();
  }

  /** Drop an open or claimed order (for example when its issue closed or assignee was removed). */
  drop(orderId: string, note?: string): DropWorkOrderResult {
    const cleanNote = normalizeOptionalHandoff(note);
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
             updated_at = ?
         WHERE order_id = ? AND state IN ('open', 'claimed')`,
        [cleanNote, this.stamp(), orderId],
      );
      return { ok: true, order: this.get(orderId)! };
    }).immediate();
  }
}
