/**
 * Read-only agent view in the record shape the dashboard agent view reads (rfcclub/anima#1133).
 *
 * State comes only from data the server already holds: the room mount and the work orders in the work
 * database. Nothing here writes: the work database is opened read-only and only when it already exists,
 * never through `WorkStore.open` (which creates directories, switches journal mode and runs migrations).
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

export type AgentViewState = "working" | "waiting" | "idle" | "offline";

export interface AgentViewSource {
  name: string;
  label: string;
  mount: "ok" | "missing";
  lastSession: string | null;
}

export interface CurrentOrder {
  workId: string;
  state: string;
  updatedAt: string;
}

export interface AgentViewRecord {
  id: string;
  name: string;
  harness: "anima";
  state?: AgentViewState;
  online: boolean;
  last_seen?: string;
  order_id?: string;
}

/** Work states in which a session is executing the order. */
const EXECUTING = new Set(["running", "revising"]);
/** Work states that are finished and no longer a current order. */
const FINISHED = new Set(["accepted"]);

/**
 * The current order per agent (keyed by the work's author), read without side effects. A missing,
 * in-memory or unreadable database yields no orders, so state is then left unknown rather than guessed.
 */
export function readCurrentOrders(dbPath: string): Map<string, CurrentOrder> {
  const orders = new Map<string, CurrentOrder>();
  if (dbPath === ":memory:" || !existsSync(dbPath)) return orders;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db
      .query("SELECT work_id, author, state, updated_at FROM works WHERE state != 'accepted'")
      .all() as Array<{ work_id: string; author: string; state: string; updated_at: string }>;
    for (const row of rows) {
      if (FINISHED.has(row.state)) continue;
      const candidate: CurrentOrder = { workId: row.work_id, state: row.state, updatedAt: row.updated_at };
      const held = orders.get(row.author);
      if (!held || rank(candidate) > rank(held) || (rank(candidate) === rank(held) && candidate.updatedAt > held.updatedAt)) {
        orders.set(row.author, candidate);
      }
    }
  } catch {
    orders.clear();
  } finally {
    db?.close();
  }
  return orders;
}

function rank(order: CurrentOrder): number {
  return EXECUTING.has(order.state) ? 1 : 0;
}

/**
 * Map one agent to the dashboard record:
 * - an executing order (running, revising) is `working`;
 * - any other unfinished order (queued, checkpointed, in-review, blocked) is `waiting`;
 * - no order and a missing room mount is `offline`;
 * - otherwise the server cannot tell idle from busy in a conversation, so `state` is omitted.
 */
export function toAgentView(agent: AgentViewSource, order: CurrentOrder | undefined): AgentViewRecord {
  const online = agent.mount === "ok";
  const record: AgentViewRecord = { id: agent.name, name: agent.label || agent.name, harness: "anima", online };
  if (order) record.state = EXECUTING.has(order.state) ? "working" : "waiting";
  else if (!online) record.state = "offline";
  if (agent.lastSession) record.last_seen = agent.lastSession;
  if (order) record.order_id = order.workId;
  return record;
}
