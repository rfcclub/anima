/**
 * Daily budget caps (anima #30, slice 2/3 of #10).
 *
 * Config, per agent with a colony default:
 *
 *   budget:
 *     dailyUsd: 5          # the cap for one operator-local day
 *     warnAt: 0.8          # fraction of the cap that sends a warning notice
 *     onExceed: request    # request | pause | downgrade
 *     downgradeTo: []      # models the owner accepts at the cap (downgrade only)
 *     timeZone: America/New_York
 *
 * The ledger is read before each autonomous provider call. At `warnAt` the
 * guard logs and sends a notice. At the cap the agent's autonomous model calls
 * stop: `request` (the default) asks the owner to approve more budget for the
 * day, `pause` waits for the next day, and `downgrade` keeps going only on the
 * models listed in `downgradeTo`, so the agent never drops to a model the owner
 * has not vouched for. An approval raises that day's cap and work resumes.
 * Direct chat is never stopped. Every change of an agent's budget state is logged.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import type { Database } from "bun:sqlite";
import { getPrice, type ModelPrice } from "./pricing";
import { CostReporter, type ReporterOptions } from "./reporter";

export type BudgetExceedAction = "request" | "pause" | "downgrade";

export interface BudgetSettings {
  dailyUsd: number;
  warnAt: number;
  onExceed: BudgetExceedAction;
  /** Models (model@provider) the owner accepts once the cap is reached; used only by `downgrade`. */
  downgradeTo: string[];
  /** IANA zone whose midnight starts a budget day. */
  timeZone: string;
}

/** A budget block as written: every field optional, so an agent can override part of the colony default. */
export type BudgetOverrides = Partial<BudgetSettings>;

export const DEFAULT_WARN_AT = 0.8;
export const DEFAULT_ON_EXCEED: BudgetExceedAction = "request";
export const DEFAULT_BUDGET_TIME_ZONE = "America/New_York";

export class BudgetConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetConfigError";
  }
}

/** Reads a `budget:` block. Absent returns undefined; a wrong field throws with its path. */
export function parseBudgetBlock(raw: unknown, path = "budget"): BudgetOverrides | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new BudgetConfigError(`invalid field: ${path}`);
  const block = raw as Record<string, unknown>;
  const out: BudgetOverrides = {};
  if (block.dailyUsd !== undefined) {
    if (typeof block.dailyUsd !== "number" || !Number.isFinite(block.dailyUsd) || block.dailyUsd < 0) {
      throw new BudgetConfigError(`invalid field: ${path}.dailyUsd (a number >= 0)`);
    }
    out.dailyUsd = block.dailyUsd;
  }
  if (block.warnAt !== undefined) {
    if (typeof block.warnAt !== "number" || !(block.warnAt > 0 && block.warnAt <= 1)) {
      throw new BudgetConfigError(`invalid field: ${path}.warnAt (a number in (0, 1])`);
    }
    out.warnAt = block.warnAt;
  }
  if (block.onExceed !== undefined) {
    if (block.onExceed !== "request" && block.onExceed !== "pause" && block.onExceed !== "downgrade") {
      throw new BudgetConfigError(`invalid field: ${path}.onExceed (request | pause | downgrade)`);
    }
    out.onExceed = block.onExceed;
  }
  if (block.downgradeTo !== undefined) {
    const list = block.downgradeTo;
    if (!Array.isArray(list) || !list.every((ref) => typeof ref === "string" && /^[^@\s]+@[^@\s]+$/.test(ref))) {
      throw new BudgetConfigError(`invalid field: ${path}.downgradeTo (a list of model@provider)`);
    }
    out.downgradeTo = list as string[];
  }
  if (block.timeZone !== undefined) {
    if (typeof block.timeZone !== "string" || !isValidTimeZone(block.timeZone)) {
      throw new BudgetConfigError(`invalid field: ${path}.timeZone (an IANA time zone)`);
    }
    out.timeZone = block.timeZone;
  }
  return out;
}

/** The agent's block over the colony default, field by field. No `dailyUsd` on either side means no budget. */
export function resolveBudget(agent?: BudgetOverrides, colony?: BudgetOverrides): BudgetSettings | undefined {
  const dailyUsd = agent?.dailyUsd ?? colony?.dailyUsd;
  if (dailyUsd === undefined) return undefined;
  return {
    dailyUsd,
    warnAt: agent?.warnAt ?? colony?.warnAt ?? DEFAULT_WARN_AT,
    onExceed: agent?.onExceed ?? colony?.onExceed ?? DEFAULT_ON_EXCEED,
    downgradeTo: agent?.downgradeTo ?? colony?.downgradeTo ?? [],
    timeZone: agent?.timeZone ?? colony?.timeZone ?? DEFAULT_BUDGET_TIME_ZONE,
  };
}

function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone's offset from UTC at an instant, in ms (positive east of UTC). */
function zoneOffsetMs(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(instantMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/** The local calendar date (YYYY-MM-DD) of an instant in the zone. */
function localDateKey(instantMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(instantMs));
}

/**
 * The first instant of a calendar date in the zone: local midnight, or the moment the clock jumps
 * into the date when a DST change skips 00:00 (as in America/Santiago or America/Havana). Each
 * offset in force around the date gives a candidate; the earliest one that falls on the date wins.
 */
function localMidnightUtc(year: number, month: number, day: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day);
  const key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const offsets = new Set([-86_400_000, 0, 86_400_000].map((shift) => zoneOffsetMs(guess + shift, timeZone)));
  const onDate = [...offsets].map((offset) => guess - offset).filter((instant) => localDateKey(instant, timeZone) === key);
  if (onDate.length > 0) return Math.min(...onDate);
  const instant = guess - zoneOffsetMs(guess, timeZone);
  return guess - zoneOffsetMs(instant, timeZone);
}

export interface BudgetDay {
  /** The local calendar date, YYYY-MM-DD. */
  key: string;
  /** ISO-8601 UTC instant of local midnight that starts the day. */
  since: string;
  /** ISO-8601 UTC instant of the next local midnight. */
  until: string;
}

/** The operator-local day containing `nowMs`. A DST day is 23 or 25 hours long. */
export function budgetDay(nowMs: number, timeZone: string): BudgetDay {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(nowMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const year = get("year"), month = get("month"), day = get("day");
  const start = localMidnightUtc(year, month, day, timeZone);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const end = localMidnightUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone);
  const key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { key, since: new Date(start).toISOString(), until: new Date(end).toISOString() };
}

export type BudgetState = "unbudgeted" | "ok" | "warn" | "exceeded";

export interface BudgetDecision {
  agentId: string;
  state: BudgetState;
  spentUsd: number;
  /** The configured cap. */
  dailyUsd?: number;
  /** Extra budget the owner approved for this day. */
  approvedUsd?: number;
  /** The cap in force: dailyUsd plus approvedUsd. */
  capUsd?: number;
  day?: string;
  /** Set only when the state is `exceeded`. */
  action?: BudgetExceedAction;
  /** With action `downgrade`: the only models the agent may use. */
  downgradeTo?: string[];
}

/** Extra USD the owner approved for an agent on a budget day (YYYY-MM-DD). */
export type ApprovalReader = (agentId: string, day: string) => number;

/** Reads one agent's estimated spend in [since, until). */
export type SpendReader = (agentId: string, since: string, until: string) => number | Promise<number>;

export type BudgetLog = (level: "info" | "error", msg: string, fields?: Record<string, unknown>) => void;

export interface BudgetGuardOptions {
  /** The agent's resolved budget, or undefined for no budget. */
  budgetFor: (agentId: string) => BudgetSettings | undefined;
  spend: SpendReader;
  /** Approvals of extra budget; default none. */
  approved?: ApprovalReader;
  now?: () => number;
  /** Sends the once-per-day warning (Telegram in production). Failures are logged, never thrown. */
  notify?: (text: string) => void | Promise<void>;
  log?: BudgetLog;
}

export class BudgetGuard {
  private readonly now: () => number;
  private readonly log: BudgetLog;
  private readonly lastState = new Map<string, string>();
  private readonly noticeSent = new Map<string, string>();
  private readonly noDowngradeList = new Set<string>();

  constructor(private readonly options: BudgetGuardOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((level, msg, fields) => (level === "error" ? console.error : console.log)(`[budget] ${msg}`, fields ?? {}));
  }

  /**
   * Reads the ledger for the agent's current day and says where it stands. A spend that cannot be
   * read counts as within budget. Approved extra budget for the day raises the cap.
   */
  async check(agentId: string): Promise<BudgetDecision> {
    const settings = this.options.budgetFor(agentId);
    if (!settings) return { agentId, state: "unbudgeted", spentUsd: 0 };

    const day = budgetDay(this.now(), settings.timeZone);
    let approvedUsd = 0;
    try {
      approvedUsd = this.options.approved?.(agentId, day.key) ?? 0;
    } catch (error) {
      this.log("error", "budget approvals could not be read; using the configured cap", { agent: agentId, error: String(error) });
    }
    const capUsd = settings.dailyUsd + approvedUsd;
    const base = { agentId, dailyUsd: settings.dailyUsd, approvedUsd, capUsd, day: day.key };

    let spentUsd: number;
    try {
      spentUsd = await this.options.spend(agentId, day.since, day.until);
    } catch (error) {
      this.log("error", "budget spend could not be read; treating as within budget", { agent: agentId, error: String(error) });
      return { ...base, state: "ok", spentUsd: 0 };
    }

    let state: BudgetState = "ok";
    if (spentUsd >= capUsd) state = "exceeded";
    else if (spentUsd >= capUsd * settings.warnAt) state = "warn";

    const decision: BudgetDecision = { ...base, state, spentUsd };
    if (state === "exceeded") {
      decision.action = this.actionFor(agentId, settings);
      if (decision.action === "downgrade") decision.downgradeTo = settings.downgradeTo;
    }
    this.recordChange(decision);
    if (state === "warn" || state === "exceeded") await this.warnOnce(decision);
    return decision;
  }

  /** True when the agent is over its cap and may not keep going on approved cheaper models. */
  async isPaused(agentId: string): Promise<boolean> {
    const decision = await this.check(agentId);
    return decision.state === "exceeded" && decision.action !== "downgrade";
  }

  /** `downgrade` with no `downgradeTo` has no model the owner vouched for, so it asks for budget instead. */
  private actionFor(agentId: string, settings: BudgetSettings): BudgetExceedAction {
    if (settings.onExceed !== "downgrade" || settings.downgradeTo.length > 0) return settings.onExceed;
    if (!this.noDowngradeList.has(agentId)) {
      this.noDowngradeList.add(agentId);
      this.log("error", "budget downgrade has no downgradeTo list; asking for more budget instead", { agent: agentId });
    }
    return "request";
  }

  private recordChange(decision: BudgetDecision): void {
    const label = `${decision.day}:${decision.state}`;
    if (this.lastState.get(decision.agentId) === label) return;
    this.lastState.set(decision.agentId, label);
    this.log("info", "budget state changed", {
      agent: decision.agentId,
      day: decision.day,
      state: decision.state,
      spentUsd: round(decision.spentUsd),
      capUsd: decision.capUsd,
      ...(decision.action ? { action: decision.action } : {}),
    });
  }

  private async warnOnce(decision: BudgetDecision): Promise<void> {
    // One warning and one cap notice per agent per day, and again after an approval raises the cap.
    const key = `${decision.agentId}:${decision.state}`;
    const sent = `${decision.day}:${decision.capUsd}`;
    if (this.noticeSent.get(key) === sent) return;
    this.noticeSent.set(key, sent);
    const text = noticeText(decision);
    this.log("info", "budget warning", { agent: decision.agentId, day: decision.day, spentUsd: round(decision.spentUsd), capUsd: decision.capUsd, state: decision.state });
    if (!this.options.notify) return;
    try {
      await this.options.notify(text);
    } catch (error) {
      this.log("error", "budget notice failed", { agent: decision.agentId, error: String(error) });
    }
  }
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function noticeText(d: BudgetDecision): string {
  const approved = d.approvedUsd ? `, including $${round(d.approvedUsd)} approved today` : "";
  const usage = `$${round(d.spentUsd)} of $${round(d.capUsd ?? 0)}${approved}`;
  if (d.state !== "exceeded") {
    return `Budget: ${d.agentId} has used ${Math.round((d.spentUsd / (d.capUsd || 1)) * 100)}% of its daily cap (${usage}).`;
  }
  const head = `Budget: ${d.agentId} reached its daily cap (${usage}).`;
  if (d.action === "downgrade") return `${head} It continues only on the approved models: ${(d.downgradeTo ?? []).join(", ")}.`;
  if (d.action === "pause") return `${head} Its autonomous work is paused until tomorrow.`;
  return `${head} Its autonomous work is paused. To allow more today, run: anima budget approve ${d.agentId} <usd>`;
}

/** A SpendReader over the cost ledger: the estimated USD of the agent's calls in the window. */
export function ledgerSpendReader(db: Database, options: ReporterOptions = {}): SpendReader {
  const reporter = new CostReporter(db, options);
  return (agentId, since, until) => reporter.summary({ agentId, since, until }).estimatedCost;
}

/** Price per million tokens used to rank models; free and plan models cost nothing per call. */
export function modelRank(price: ModelPrice): number {
  if (price.free || price.plan) return 0;
  return price.input + price.output;
}

/** The candidates ordered cheapest first by the pricing table; ties keep their original order. */
export function orderByCost<T extends { provider: string; model: string }>(
  candidates: readonly T[],
  priceOf: (provider: string, model: string) => ModelPrice = getPrice,
): T[] {
  return candidates
    .map((c, index) => ({ c, index, rank: modelRank(priceOf(c.provider, c.model)) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ c }) => c);
}

/** The cheapest of the given candidates by the pricing table; ties keep the earlier entry. */
export function cheapestCandidate<T extends { provider: string; model: string }>(
  candidates: readonly T[],
  priceOf: (provider: string, model: string) => ModelPrice = getPrice,
): T | undefined {
  return orderByCost(candidates, priceOf)[0];
}

/** Where the colony default lives: ANIMA_BUDGET_CONFIG, else $ANIMA_HOME/budget.yaml (default ~/.anima). */
export function resolveColonyBudgetPath(env: Record<string, string | undefined> = process.env): string {
  if (env.ANIMA_BUDGET_CONFIG) return env.ANIMA_BUDGET_CONFIG;
  return join(env.ANIMA_HOME ?? join(env.HOME ?? homedir(), ".anima"), "budget.yaml");
}

/** Reads the colony default file. Missing file: no default. The file holds a `budget:` block or the fields at top level. */
export function loadColonyBudget(path: string): BudgetOverrides | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = yaml.load(readFileSync(path, "utf8")) as unknown;
  if (parsed === undefined || parsed === null) return undefined;
  const block = typeof parsed === "object" && parsed !== null && "budget" in parsed ? (parsed as Record<string, unknown>).budget : parsed;
  return parseBudgetBlock(block, "budget");
}

/** Reads each room's `budget:` block from `<roomsDir>/<agent>/config.yaml`. A room whose block is invalid is logged and has none. */
export async function loadRoomBudgets(roomsDir: string, log?: BudgetLog): Promise<Map<string, BudgetOverrides>> {
  const out = new Map<string, BudgetOverrides>();
  if (!existsSync(roomsDir)) return out;
  const { readdir } = await import("node:fs/promises");
  for (const entry of await readdir(roomsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
    const configPath = join(roomsDir, entry.name, "config.yaml");
    if (!existsSync(configPath)) continue;
    try {
      const cfg = yaml.load(readFileSync(configPath, "utf8")) as Record<string, unknown> | undefined;
      const block = parseBudgetBlock(cfg?.budget, `${entry.name}.budget`);
      if (block) out.set(entry.name, block);
    } catch (error) {
      log?.("error", "room budget ignored", { agent: entry.name, error: String(error) });
    }
  }
  return out;
}

export interface CreateBudgetGuardOptions {
  roomsDir: string;
  /** Colony default file; default resolveColonyBudgetPath(). */
  colonyPath?: string;
  /** Spend source; default the process cost ledger. */
  spend?: SpendReader;
  /** Approvals of extra budget; default the approvals file (resolveBudgetApprovalsPath()). */
  approved?: ApprovalReader;
  notify?: BudgetGuardOptions["notify"];
  log?: BudgetLog;
  now?: () => number;
}

/**
 * Builds the guard from the colony default and the room configs, read once at start. Returns
 * undefined when neither sets a `dailyUsd`, so a colony without budgets runs exactly as before.
 */
export async function createBudgetGuard(options: CreateBudgetGuardOptions): Promise<BudgetGuard | undefined> {
  const colonyPath = options.colonyPath ?? resolveColonyBudgetPath();
  let colony: BudgetOverrides | undefined;
  try {
    colony = loadColonyBudget(colonyPath);
  } catch (error) {
    options.log?.("error", "colony budget ignored", { error: String(error) });
  }
  const rooms = await loadRoomBudgets(options.roomsDir, options.log);
  const anyCap = colony?.dailyUsd !== undefined || [...rooms.values()].some((b) => b.dailyUsd !== undefined);
  if (!anyCap) return undefined;

  let spend = options.spend;
  if (!spend) {
    // A reader connection on the same file the meter writes (ANIMA_COST_DB, default ~/.anima/cost.db).
    const { openCostDb, resolveCostDbPath } = await import("./logger");
    spend = ledgerSpendReader(openCostDb(resolveCostDbPath(process.env)));
  }
  return new BudgetGuard({
    budgetFor: (agentId) => resolveBudget(rooms.get(agentId), colony),
    spend,
    approved: options.approved ?? fileApprovalReader(resolveBudgetApprovalsPath()),
    notify: options.notify,
    log: options.log,
    now: options.now,
  });
}

// --- Approvals of extra budget ---

export interface BudgetApproval {
  agent: string;
  /** The agent's budget day, YYYY-MM-DD in its time zone. */
  day: string;
  usd: number;
  /** ISO-8601 instant the approval was recorded. */
  at: string;
}

/** Where approvals live: ANIMA_BUDGET_APPROVALS, else $ANIMA_HOME/budget-approvals.json (default ~/.anima). */
export function resolveBudgetApprovalsPath(env: Record<string, string | undefined> = process.env): string {
  if (env.ANIMA_BUDGET_APPROVALS) return env.ANIMA_BUDGET_APPROVALS;
  return join(env.ANIMA_HOME ?? join(env.HOME ?? homedir(), ".anima"), "budget-approvals.json");
}

/** Every recorded approval. A missing file has none; a malformed one throws. */
export function readBudgetApprovals(path: string): BudgetApproval[] {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { approvals?: unknown };
  if (!Array.isArray(parsed?.approvals)) throw new Error(`invalid budget approvals file: ${path}`);
  return parsed.approvals.filter((a): a is BudgetApproval =>
    typeof a === "object" && a !== null &&
    typeof (a as BudgetApproval).agent === "string" &&
    typeof (a as BudgetApproval).day === "string" &&
    typeof (a as BudgetApproval).usd === "number" && Number.isFinite((a as BudgetApproval).usd) && (a as BudgetApproval).usd > 0);
}

/** Reads the approvals file on each check, so an approval takes effect without a restart. */
export function fileApprovalReader(path: string): ApprovalReader {
  return (agentId, day) => readBudgetApprovals(path)
    .filter((a) => a.agent === agentId && a.day === day)
    .reduce((sum, a) => sum + a.usd, 0);
}

/** Records an approval of extra budget, written atomically. Approvals older than 31 days are dropped. */
export function recordBudgetApproval(path: string, approval: BudgetApproval, nowMs = Date.now()): void {
  if (!(Number.isFinite(approval.usd) && approval.usd > 0)) throw new BudgetConfigError("an approval needs a USD amount > 0");
  const keepAfter = new Date(nowMs - 31 * 86_400_000).toISOString().slice(0, 10);
  const approvals = [...readBudgetApprovals(path).filter((a) => a.day >= keepAfter), approval];
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ approvals }, null, 2) + "\n");
  renameSync(tmp, path);
}

/**
 * `anima budget approve <agent> <usd>`: adds extra budget for the agent's current day (in its own
 * time zone) and returns the new cap. The running server reads approvals on each check.
 */
export async function approveBudget(options: {
  agent: string;
  usd: number;
  roomsDir: string;
  colonyPath?: string;
  approvalsPath?: string;
  now?: number;
}): Promise<{ day: string; dailyUsd: number; approvedUsd: number; capUsd: number }> {
  const colonyPath = options.colonyPath ?? resolveColonyBudgetPath();
  const rooms = await loadRoomBudgets(options.roomsDir);
  const settings = resolveBudget(rooms.get(options.agent), loadColonyBudget(colonyPath));
  if (!settings) throw new BudgetConfigError(`${options.agent} has no daily budget`);
  const now = options.now ?? Date.now();
  const day = budgetDay(now, settings.timeZone).key;
  const approvalsPath = options.approvalsPath ?? resolveBudgetApprovalsPath();
  recordBudgetApproval(approvalsPath, { agent: options.agent, day, usd: options.usd, at: new Date(now).toISOString() }, now);
  const approvedUsd = fileApprovalReader(approvalsPath)(options.agent, day);
  return { day, dailyUsd: settings.dailyUsd, approvedUsd, capUsd: settings.dailyUsd + approvedUsd };
}
