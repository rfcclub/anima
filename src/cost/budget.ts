/**
 * Daily budget caps (anima #30, slice 2/3 of #10).
 *
 * Config, per agent with a colony default:
 *
 *   budget:
 *     dailyUsd: 5          # the cap for one operator-local day
 *     warnAt: 0.8          # fraction of the cap that sends one notice per day
 *     onExceed: downgrade  # downgrade | pause
 *     timeZone: America/New_York
 *
 * The ledger is read before each provider call. At `warnAt` the guard logs and
 * sends one notice per agent per day. At the cap, `downgrade` tells the
 * ModeRouter to use the cheapest configured model, and `pause` tells the
 * reflection scheduler to skip autonomous ticks; direct chat still runs.
 * Every change of an agent's budget state is logged.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import type { Database } from "bun:sqlite";
import { getPrice, type ModelPrice } from "./pricing";
import { CostReporter, type ReporterOptions } from "./reporter";

export type BudgetExceedAction = "downgrade" | "pause";

export interface BudgetSettings {
  dailyUsd: number;
  warnAt: number;
  onExceed: BudgetExceedAction;
  /** IANA zone whose midnight starts a budget day. */
  timeZone: string;
}

/** A budget block as written: every field optional, so an agent can override part of the colony default. */
export type BudgetOverrides = Partial<BudgetSettings>;

export const DEFAULT_WARN_AT = 0.8;
export const DEFAULT_ON_EXCEED: BudgetExceedAction = "pause";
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
    if (block.onExceed !== "downgrade" && block.onExceed !== "pause") {
      throw new BudgetConfigError(`invalid field: ${path}.onExceed (downgrade | pause)`);
    }
    out.onExceed = block.onExceed;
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

/** The UTC instant of local midnight on a calendar date in the zone. Two passes settle a DST shift. */
function localMidnightUtc(year: number, month: number, day: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day);
  let instant = guess - zoneOffsetMs(guess, timeZone);
  instant = guess - zoneOffsetMs(instant, timeZone);
  return instant;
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
  dailyUsd?: number;
  day?: string;
  /** Set only when the state is `exceeded`. */
  action?: BudgetExceedAction;
}

/** Reads one agent's estimated spend in [since, until). */
export type SpendReader = (agentId: string, since: string, until: string) => number | Promise<number>;

export type BudgetLog = (level: "info" | "error", msg: string, fields?: Record<string, unknown>) => void;

export interface BudgetGuardOptions {
  /** The agent's resolved budget, or undefined for no budget. */
  budgetFor: (agentId: string) => BudgetSettings | undefined;
  spend: SpendReader;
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

  constructor(private readonly options: BudgetGuardOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((level, msg, fields) => (level === "error" ? console.error : console.log)(`[budget] ${msg}`, fields ?? {}));
  }

  /** Reads the ledger for the agent's current day and says where it stands. A spend that cannot be read counts as within budget. */
  async check(agentId: string): Promise<BudgetDecision> {
    const settings = this.options.budgetFor(agentId);
    if (!settings) return { agentId, state: "unbudgeted", spentUsd: 0 };

    const day = budgetDay(this.now(), settings.timeZone);
    let spentUsd: number;
    try {
      spentUsd = await this.options.spend(agentId, day.since, day.until);
    } catch (error) {
      this.log("error", "budget spend could not be read; treating as within budget", { agent: agentId, error: String(error) });
      return { agentId, state: "ok", spentUsd: 0, dailyUsd: settings.dailyUsd, day: day.key };
    }

    let state: BudgetState = "ok";
    if (spentUsd >= settings.dailyUsd) state = "exceeded";
    else if (spentUsd >= settings.dailyUsd * settings.warnAt) state = "warn";

    const decision: BudgetDecision = {
      agentId,
      state,
      spentUsd,
      dailyUsd: settings.dailyUsd,
      day: day.key,
      ...(state === "exceeded" ? { action: settings.onExceed } : {}),
    };
    this.recordChange(decision);
    if (state === "warn" || state === "exceeded") await this.warnOnce(decision, settings);
    return decision;
  }

  /** True when the agent is over its cap and its budget says to pause autonomous work. */
  async isPaused(agentId: string): Promise<boolean> {
    const decision = await this.check(agentId);
    return decision.state === "exceeded" && decision.action === "pause";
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
      dailyUsd: decision.dailyUsd,
      ...(decision.action ? { action: decision.action } : {}),
    });
  }

  private async warnOnce(decision: BudgetDecision, settings: BudgetSettings): Promise<void> {
    // At most one warn notice and one cap notice per agent per day.
    const key = `${decision.agentId}:${decision.state}`;
    if (this.noticeSent.get(key) === decision.day) return;
    this.noticeSent.set(key, decision.day!);
    const percent = Math.round((decision.spentUsd / settings.dailyUsd) * 100);
    const text = decision.state === "exceeded"
      ? `Budget: ${decision.agentId} reached its daily cap ($${round(decision.spentUsd)} of $${settings.dailyUsd}); action: ${settings.onExceed}.`
      : `Budget: ${decision.agentId} has used ${percent}% of its daily cap ($${round(decision.spentUsd)} of $${settings.dailyUsd}).`;
    this.log("info", "budget warning", { agent: decision.agentId, day: decision.day, spentUsd: round(decision.spentUsd), dailyUsd: settings.dailyUsd, state: decision.state });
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
    notify: options.notify,
    log: options.log,
    now: options.now,
  });
}
