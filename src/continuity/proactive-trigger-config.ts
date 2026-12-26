/**
 * Configuration and clock helpers for the proactive idle trigger (#1343).
 *
 * Default off. There is no default schedule, quiet hours, timezone or cap: a config that turns the trigger on
 * must name every one of them, and a config that is incomplete or invalid is refused (fail closed), never filled
 * in.
 */

import { insideWindow } from "./proactive-trigger-rules";

/** The one trigger this slice knows: a look back after owner silence. */
export const IDLE_TRIGGER_KIND = "idle-lookback";

export type OccurrenceSlot = "day" | "hour";

export interface BudgetAmounts {
  calls: number;
  tokens: number;
  timeMs: number;
}

export interface ProactiveTriggerConfig {
  enabled: true;
  agentId: string;
  /** Owner channel id, for Telegram `telegram:<chatId>`. */
  channel: string;
  idleMs: number;
  cooldownMs: number;
  /** Allowed hours in the configured timezone, as minutes of the day. Start after end wraps past midnight. */
  allowedHours: { startMinute: number; endMinute: number };
  timezone: string;
  /** One occurrence per owner generation and slot: a local calendar day or an absolute hour. */
  slot: OccurrenceSlot;
  /** Finite lifetime caps for this agent and channel. They are never refilled. */
  caps: BudgetAmounts;
  /** What one admitted occurrence reserves. */
  perOccurrence: BudgetAmounts;
  /** Opt-in for shadow delivery recording (#1345). Off unless `shadowDelivery: true`. Never sends anything. */
  shadowDelivery: boolean;
}

export type ProactiveConfigResult =
  | { ok: true; enabled: false }
  | { ok: true; enabled: true; config: ProactiveTriggerConfig }
  | { ok: false; reason: string };

/** Parses the operator's raw config. Absent or `enabled` not true is off; `enabled: true` must be complete. */
export function parseProactiveTriggerConfig(raw: unknown): ProactiveConfigResult {
  if (raw === undefined || raw === null) return { ok: true, enabled: false };
  if (typeof raw !== "object") return { ok: false, reason: "config-not-an-object" };
  const value = raw as Record<string, unknown>;
  if (value.enabled !== true) return { ok: true, enabled: false };
  const agentId = nonEmpty(value.agentId);
  if (!agentId) return { ok: false, reason: "agent-id-missing" };
  const channel = nonEmpty(value.channel);
  if (!channel) return { ok: false, reason: "channel-missing" };
  const idleMs = positiveInt(value.idleMs);
  if (idleMs === null) return { ok: false, reason: "idle-interval-invalid" };
  const cooldownMs = positiveInt(value.cooldownMs);
  if (cooldownMs === null) return { ok: false, reason: "cooldown-invalid" };
  const timezone = nonEmpty(value.timezone);
  if (!timezone || !isValidTimezone(timezone)) return { ok: false, reason: "timezone-invalid" };
  const hours = value.allowedHours as Record<string, unknown> | undefined;
  const startMinute = hours ? parseClock(hours.start) : null;
  const endMinute = hours ? parseClock(hours.end) : null;
  if (startMinute === null || endMinute === null || startMinute === endMinute) return { ok: false, reason: "allowed-hours-invalid" };
  if (value.slot !== "day" && value.slot !== "hour") return { ok: false, reason: "slot-invalid" };
  const caps = parseAmounts(value.caps);
  if (!caps) return { ok: false, reason: "caps-invalid" };
  const perOccurrence = parseAmounts(value.perOccurrence);
  if (!perOccurrence) return { ok: false, reason: "per-occurrence-invalid" };
  if (perOccurrence.calls > caps.calls || perOccurrence.tokens > caps.tokens || perOccurrence.timeMs > caps.timeMs) {
    return { ok: false, reason: "per-occurrence-exceeds-caps" };
  }
  return {
    ok: true,
    enabled: true,
    config: {
      enabled: true,
      agentId,
      channel,
      idleMs,
      cooldownMs,
      allowedHours: { startMinute, endMinute },
      timezone,
      slot: value.slot,
      caps,
      perOccurrence,
      shadowDelivery: value.shadowDelivery === true,
    },
  };
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** The local minute of day (0..1439) in the timezone, or null when the timezone is invalid. */
export function localMinuteOfDay(now: number, timezone: string): number | null {
  const parts = localParts(now, timezone);
  return parts ? parts.hour * 60 + parts.minute : null;
}

/** 1 when `now` falls inside the allowed hours of the configured timezone; 0 otherwise, and 0 on a bad timezone. */
export function insideAllowedHours(now: number, config: Pick<ProactiveTriggerConfig, "allowedHours" | "timezone">): boolean {
  const minute = localMinuteOfDay(now, config.timezone);
  if (minute === null) return false;
  return insideWindow(minute, config.allowedHours.startMinute, config.allowedHours.endMinute) === 1;
}

/**
 * The occurrence slot of an instant. A day is the local calendar date in the configured timezone (so a daylight
 * saving change moves no slot boundary off midnight); an hour is the absolute hour, which a repeated local hour
 * cannot collapse. Null when the timezone is invalid.
 */
export function slotFor(now: number, config: Pick<ProactiveTriggerConfig, "slot" | "timezone">): string | null {
  if (config.slot === "hour") return `hour:${Math.floor(now / 3_600_000)}`;
  const parts = localParts(now, config.timezone);
  if (!parts) return null;
  return `day:${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function localParts(now: number, timezone: string): { year: number; month: number; day: number; hour: number; minute: number } | null {
  if (!Number.isFinite(now)) return null;
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    const out: Record<string, number> = {};
    for (const part of formatter.formatToParts(new Date(now))) {
      if (part.type !== "literal") out[part.type] = Number(part.value);
    }
    const { year, month, day, hour, minute } = out;
    if ([year, month, day, hour, minute].some((n) => !Number.isFinite(n))) return null;
    return { year, month, day, hour: hour === 24 ? 0 : hour, minute };
  } catch {
    return null;
  }
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function parseClock(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function parseAmounts(value: unknown): BudgetAmounts | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const calls = positiveInt(raw.calls);
  const tokens = positiveInt(raw.tokens);
  const timeMs = positiveInt(raw.timeMs);
  return calls === null || tokens === null || timeMs === null ? null : { calls, tokens, timeMs };
}
