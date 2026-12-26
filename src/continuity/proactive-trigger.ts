/**
 * The opt-in idle trigger of the proactive background trial (#1343): it decides when a background preparation run
 * may start, and stops at an admitted occurrence with a budget reservation. It prepares and sends nothing.
 *
 * Everything is off by default. With no enabled config, `start()` arms no timer and the owner-activity recorder
 * does nothing. The rules live in `proactive-trigger-rules.ts` (gdp-wired); the persistent state lives in the
 * proactive ledger.
 */

import type { AdmitResult, ProactiveLedger } from "./proactive-ledger";
import { parseProactiveTriggerConfig, type ProactiveTriggerConfig } from "./proactive-trigger-config";

export interface TriggerClock {
  now(): number;
}

export interface TriggerTimers {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const DEFAULT_TICK_MS = 60_000;

export interface IdleTriggerOptions {
  ledger: ProactiveLedger;
  /** Raw operator config. Absent, or `enabled` not true, means off. An enabled but invalid config fails closed. */
  config: unknown;
  clock?: TriggerClock;
  timers?: TriggerTimers;
  tickMs?: number;
  /** Called once per admitted occurrence. The slice ends here: it must not send anything itself. */
  onAdmitted?: (result: Extract<AdmitResult, { admitted: true }>) => void;
  log?: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

export class ProactiveIdleTrigger {
  readonly enabled: boolean;
  readonly refusal: string | null;
  private readonly config: ProactiveTriggerConfig | null;
  private handle: unknown = undefined;
  private armed = false;

  constructor(private readonly options: IdleTriggerOptions) {
    const parsed = parseProactiveTriggerConfig(options.config);
    this.config = parsed.ok && parsed.enabled ? parsed.config : null;
    this.enabled = this.config !== null;
    this.refusal = parsed.ok ? null : parsed.reason;
    if (!parsed.ok) options.log?.("warn", "proactive idle trigger refused its config", { type: "proactive_trigger_config_refused", reason: parsed.reason });
  }

  /** Arms the interval timer. A disabled or invalid config arms nothing. */
  start(): void {
    if (!this.config || this.armed) return;
    const timers = this.options.timers ?? { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) };
    this.handle = timers.setInterval(() => { this.tick(); }, this.options.tickMs ?? DEFAULT_TICK_MS);
    this.armed = true;
  }

  stop(): void {
    if (!this.armed) return;
    const timers = this.options.timers ?? { setInterval: () => undefined, clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) };
    timers.clearInterval(this.handle);
    this.handle = undefined;
    this.armed = false;
  }

  /** One decision. Safe to call twice in a slot: the second call reuses the occurrence key and reserves nothing. */
  tick(): AdmitResult {
    const config = this.config;
    if (!config) return { admitted: false, reason: "scope-mismatch" };
    const { ledger } = this.options;
    const now = (this.options.clock ?? Date).now();
    const activity = ledger.ownerActivity(config.agentId, config.channel);
    const result = ledger.admitIdle(config, {
      agentId: config.agentId,
      channel: config.channel,
      observedGeneration: activity?.generation ?? 0,
      now,
    });
    if (result.admitted) this.options.onAdmitted?.(result);
    return result;
  }
}

export interface OwnerActivityEvent {
  chatId: string;
  senderId: string;
  kind: "message" | "callback";
}

/**
 * The hook the Telegram gateway calls for an authenticated owner message or owner-initiated callback. It records
 * activity only when the trigger is enabled and the chat is the configured owner channel.
 */
export function createOwnerActivityRecorder(options: {
  ledger: ProactiveLedger;
  config: unknown;
  clock?: TriggerClock;
}): (event: OwnerActivityEvent) => void {
  const parsed = parseProactiveTriggerConfig(options.config);
  if (!parsed.ok || !parsed.enabled) return () => {};
  const config = parsed.config;
  return (event) => {
    if (config.channel !== `telegram:${event.chatId}`) return;
    options.ledger.recordOwnerActivity({ agentId: config.agentId, channel: config.channel }, (options.clock ?? Date).now());
  };
}
