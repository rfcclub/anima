/**
 * The castle's read-only view of the work store (anima #135, WL-7).
 *
 * Bounded (50 works, 200 events each), allow-listed field by field, opened read-only. It carries no
 * transcript, token, capability, key or local path, and it grants nothing about Mesh jobs: it reads
 * ANIMA's own record of the work, not the gateway.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolveWorkDbPath } from "./store";
import type { WorkState } from "./store";

export interface ProjectedEvent {
  at: string;
  kind: string;
  detail: Record<string, string | number | boolean | null | Array<string | number>>;
}

export interface ProjectedWork {
  workId: string;
  repo: string;
  issue: number;
  author: string;
  profile: string | null;
  provider: string;
  model: string;
  state: WorkState;
  blockedReason: string | null;
  pr: { number: number; url: string; head: string } | null;
  /** What the work itself used; a work carries no limit, so no allowance is shown against it. */
  usage: { sessionsUsed: number; iterationsUsed: number; execMsUsed: number };
  /** The budget of the agent that carries the work, with its open requests and waiting works (rfcclub/anima#776). */
  budget: ProjectedBudget | null;
  lastProgress: { at: string; kind: string } | null;
  events: ProjectedEvent[];
}

export interface ProjectedBudgetRequest {
  requestId: string;
  requestedMs: number;
  status: "pending" | "granted" | "refused";
  needsPerson: boolean;
  grantedBy: string | null;
  filedAt: string;
}

/** The budget of the agent that carries a work, and the works of that agent that wait for it. */
export interface ProjectedBudget {
  agent: string;
  grantedMs: number;
  spentMs: number;
  remainingMs: number;
  openRequests: ProjectedBudgetRequest[];
  waitingWorks: string[];
}

export interface WorkProjection {
  works: ProjectedWork[];
}

export interface ProjectionOptions {
  maxWorks?: number;
  maxEvents?: number;
}

/** The only event fields that leave the store. Anything else (tokens, transcripts, paths) is dropped. */
const DETAIL_KEYS = new Set([
  "state", "reason", "no", "stopCause", "iterations", "execMs", "number", "head", "steps", "stale", "type",
  "approvals", "repo", "issue", "author", "jobId", "jobIds", "deadlineMs", "chargedMs", "outcome", "reviews",
  "profile", "provider", "model", "source", "from", "to",
  // A tool call's result (rfcclub/anima#883): which tool, whether it worked, and how long it took. Never its output.
  "tool", "durationMs",
]);
const MAX_TEXT = 300;
const MAX_ARRAY = 20;

function clean(value: unknown): string | number | boolean | null | Array<string | number> | undefined {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
  if (Array.isArray(value)) return value.filter((v): v is string | number => typeof v === "string" || typeof v === "number").slice(0, MAX_ARRAY).map((v) => (typeof v === "string" ? clean(v) as string : v));
  return undefined;
}

function sanitiseDetail(detail: unknown): ProjectedEvent["detail"] {
  const out: ProjectedEvent["detail"] = {};
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return out;
  for (const [key, value] of Object.entries(detail as Record<string, unknown>)) {
    if (!DETAIL_KEYS.has(key)) continue;
    const kept = clean(value);
    if (kept !== undefined) out[key] = kept;
  }
  return out;
}

export function readWorkProjection(dbPath: string = resolveWorkDbPath(), options: ProjectionOptions = {}): WorkProjection {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return { works: [] };
  const maxWorks = options.maxWorks ?? 50;
  const maxEvents = options.maxEvents ?? 200;
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
    if (!tables.includes("works")) return { works: [] };
    const rows = db.query("SELECT * FROM works ORDER BY updated_at DESC, work_id LIMIT ?").all(maxWorks) as Array<Record<string, unknown>>;
    const budgets = readBudgets(db, tables, rows);
    const works = rows.map((r): ProjectedWork => {
      // A work carries no allowance; only what it used is read, plus the budget of the agent that carries it.
      const events = (tables.includes("work_events")
        ? (db.query(
            "SELECT at, kind, detail_json FROM (SELECT seq, at, kind, detail_json FROM work_events WHERE work_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq",
          ).all(r.work_id as string, maxEvents) as Array<{ at: string; kind: string; detail_json: string }>)
        : []
      ).map((e): ProjectedEvent => ({ at: e.at, kind: e.kind, detail: sanitiseDetail(safeParse(e.detail_json)) }));
      const last = events[events.length - 1];
      return {
        workId: r.work_id as string,
        repo: r.repo as string,
        issue: r.issue as number,
        author: r.author as string,
        profile: (r.profile as string | null) ?? null,
        provider: r.provider as string,
        model: r.model as string,
        state: r.state as WorkState,
        blockedReason: (r.blocked_reason as string | null) ?? null,
        pr: r.pr_number ? { number: r.pr_number as number, url: (r.pr_url as string) ?? "", head: (r.pr_head as string) ?? "" } : null,
        usage: {
          sessionsUsed: r.sessions_used as number,
          iterationsUsed: r.iterations_used as number, execMsUsed: r.exec_ms_used as number,
        },
        budget: budgets.get(r.author as string) ?? null,
        lastProgress: last ? { at: last.at, kind: last.kind } : null,
        events,
      };
    });
    return { works };
  } finally {
    db.close();
  }
}

/**
 * Each distinct agent's budget for the works shown, with its open requests and the works of that agent still waiting
 * (non-terminal, not running): what an operator needs to decide a request (rfcclub/anima#776). Read-only.
 */
function readBudgets(
  db: Database, tables: string[], rows: Array<Record<string, unknown>>,
): Map<string, ProjectedBudget> {
  const out = new Map<string, ProjectedBudget>();
  if (!tables.includes("agent_budgets")) return out;
  const agents = [...new Set(rows.map((r) => r.author as string))];
  for (const agent of agents) {
    const row = db.query("SELECT granted_ms, spent_ms, held_ms FROM agent_budgets WHERE agent = ?").get(agent) as
      { granted_ms: number; spent_ms: number; held_ms: number | null } | null;
    if (!row) continue;
    const openRequests = (tables.includes("budget_requests")
      ? (db.query("SELECT request_id, requested_ms, status, needs_person, granted_by, filed_at FROM budget_requests WHERE agent = ? AND status = 'pending' ORDER BY filed_at LIMIT 20")
          .all(agent) as Array<Record<string, unknown>>)
      : []
    ).map((q): ProjectedBudgetRequest => ({
      requestId: q.request_id as string, requestedMs: q.requested_ms as number,
      status: q.status as ProjectedBudgetRequest["status"], needsPerson: (q.needs_person as number) === 1,
      grantedBy: (q.granted_by as string | null) ?? null, filedAt: q.filed_at as string,
    }));
    // A waiting work is one that is not running and cannot run for want of budget, not every non-running work: a
    // queued or in-review work whose agent still has budget and no open request is not waiting on a grant, and
    // labeling it so misleads an operator about which works need one (rfcclub/anima#776 review). The agent is out of
    // spendable balance when its grant is spent. A hold alone is temporary contention, not a wait for a grant; a
    // work also waits when it has an open request of its own.
    const exhausted = row.spent_ms >= row.granted_ms;
    const workRows = db.query(
      "SELECT work_id FROM works WHERE author = ? AND state NOT IN ('accepted', 'blocked', 'running') ORDER BY created_at LIMIT 20",
    ).all(agent) as Array<{ work_id: string }>;
    const requestedWork = (workId: string): boolean => tables.includes("budget_requests") &&
      db.query("SELECT 1 FROM budget_requests WHERE work_id = ? AND status = 'pending' LIMIT 1").get(workId) !== null;
    const waitingWorks = (exhausted ? workRows : workRows.filter((w) => requestedWork(w.work_id)))
      .map((w) => w.work_id);
    // An open session holds its whole bound, so the balance an operator reads is what is neither spent nor held —
    // exactly what the store itself reports (`agentBudget`), never an overstatement of spendable budget (#776 review).
    const heldMs = row.held_ms ?? 0;
    out.set(agent, { agent, grantedMs: row.granted_ms, spentMs: row.spent_ms,
      remainingMs: Math.max(0, row.granted_ms - row.spent_ms - heldMs), openRequests, waitingWorks });
  }
  return out;
}

function safeParse(text: string): unknown {
  try { return JSON.parse(text); } catch { return {}; }
}
