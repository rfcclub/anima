/**
 * rfcclub/anima#1314: what each hosted agent reports as its current activity on its mesh heartbeat. The runtime
 * tells this tracker when a turn starts or ends and when an agent claims, releases or finishes an order; the mesh
 * sidecar reads the cached snapshot on its own heartbeat. No agent action and no model call is involved.
 *
 * Only bounded fields leave this module: activity code, state, repository, issue, pull request, order id and
 * attempt. Never a prompt, transcript, command, path or credential. A process that has seen no event has no
 * snapshot, so a crashed or restarted process reports nothing (unknown), never `working`.
 */
import { activityLevel, nextHeld, nextTurns, type ActivityEvent } from "./agent-activity-rules";

export const DEFAULT_ACTIVITY_INTERVAL_MS = 60_000;
const MIN_ACTIVITY_INTERVAL_MS = 10_000;
const MAX_ACTIVITY_INTERVAL_MS = 300_000;

export type ActivityCode = "issue_accepted" | "revision" | "review" | "turn_active" | "turn_ended" | "available" | "completed";

/** The wire shape colony-mesh accepts (version 1). */
export interface ActivitySnapshot {
  version: 1;
  activity: ActivityCode;
  state: "working" | "idle" | "completed";
  seq: number;
  since: number;
  observed_at: number;
  repo?: string;
  issue?: number;
  pr?: number;
  order?: string;
  attempt?: number;
}

export interface ActivityOrder {
  orderId: string;
  kind: "implement" | "resolve-review" | "review";
  repo: string;
  issue?: number | null;
  prNumber?: number | null;
  attempt?: number;
}

/** What the order runner calls; the tracker implements it. */
export interface OrderActivitySink {
  claimed(agent: string, order: ActivityOrder): void;
  /** The order was handed off: the agent still holds work, now carried by the continuation order. */
  handedOff?(agent: string, order: ActivityOrder): void;
  released(agent: string): void;
  finished(agent: string): void;
}

const REPO = /^[A-Za-z0-9_-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const ORDER_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** The configured report interval, or the default when unset or outside 10 s to 300 s. */
export function activityIntervalFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.ANIMA_MESH_ACTIVITY_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_ACTIVITY_INTERVAL_MS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= MIN_ACTIVITY_INTERVAL_MS && value <= MAX_ACTIVITY_INTERVAL_MS
    ? value : DEFAULT_ACTIVITY_INTERVAL_MS;
}

interface AgentState {
  seen: number;
  turns: number;
  held: number;
  order: ActivityOrder | null;
  lastEnd: "turn_ended" | "completed" | "available";
  snapshot: ActivitySnapshot | undefined;
  seq: number;
  lastKey: string;
  lastObserved: number;
}

export class AgentActivityTracker implements OrderActivitySink {
  private readonly agents = new Map<string, AgentState>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** The latest snapshot, or undefined when this process has no evidence for the agent. */
  snapshot(agent: string): ActivitySnapshot | undefined {
    return this.agents.get(agent)?.snapshot;
  }

  turnStarted(agent: string): void { this.apply(agent, "turn_start"); }
  turnEnded(agent: string): void { this.apply(agent, "turn_end"); }
  claimed(agent: string, order: ActivityOrder): void { this.apply(agent, "claim", order); }
  handedOff(agent: string, order: ActivityOrder): void { this.apply(agent, "handoff", order); }
  released(agent: string): void { this.apply(agent, "release"); }
  finished(agent: string): void { this.apply(agent, "finish"); }
  /** Forgets the agent: back to unknown. */
  restart(agent: string): void { this.agents.delete(agent); }

  /** Runs a turn: started before, ended after, whatever the outcome. */
  async trackTurn<T>(agent: string, run: () => Promise<T>): Promise<T> {
    this.turnStarted(agent);
    try { return await run(); } finally { this.turnEnded(agent); }
  }

  private apply(agent: string, event: ActivityEvent, order?: ActivityOrder): void {
    const s = this.agents.get(agent) ?? { seen: 0, turns: 0, held: 0, order: null, lastEnd: "available" as const, snapshot: undefined, seq: 0, lastKey: "", lastObserved: 0 };
    s.seen = 1;
    s.turns = nextTurns(s.turns, event);
    s.held = nextHeld(s.held, event);
    if (event === "claim" || event === "handoff") s.order = order ?? null;
    if (s.held === 0) s.order = null;
    if (event === "turn_end") s.lastEnd = "turn_ended";
    if (event === "finish") s.lastEnd = "completed";
    if (event === "release") s.lastEnd = "available";
    this.agents.set(agent, s);
    this.refresh(s);
  }

  private refresh(s: AgentState): void {
    const level = activityLevel(s.seen, s.held, s.turns);
    if (level === 0) return;
    const detail = level === 2 && s.order ? orderDetail(s.order) : {};
    const activity: ActivityCode = level === 2
      ? (s.order ? ({ implement: "issue_accepted", "resolve-review": "revision", review: "review" } as const)[s.order.kind] : "turn_active")
      : s.lastEnd;
    const state = level === 2 ? "working" : activity === "available" ? "idle" : "completed";
    const key = JSON.stringify([activity, detail]);
    if (key === s.lastKey && s.snapshot) return;
    const observed = Math.max(this.now(), s.lastObserved + 1);
    s.lastKey = key;
    s.lastObserved = observed;
    s.seq += 1;
    s.snapshot = { version: 1, activity, state, seq: s.seq, since: observed, observed_at: observed, ...detail };
  }
}

/** Only fields that pass the same checks colony-mesh applies; anything else is left out, never sent. */
function orderDetail(order: ActivityOrder): Partial<ActivitySnapshot> {
  const out: Partial<ActivitySnapshot> = {};
  if (typeof order.repo === "string" && REPO.test(order.repo)) {
    out.repo = order.repo;
    if (positive(order.issue)) out.issue = order.issue;
    if (positive(order.prNumber)) out.pr = order.prNumber;
  }
  if (ORDER_ID.test(order.orderId) && positive(order.attempt)) {
    out.order = order.orderId;
    out.attempt = order.attempt;
  }
  return out;
}

/** The one tracker of this process: order workers write to it and mesh presence reads from it. */
export const agentActivity = new AgentActivityTracker();
