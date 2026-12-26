import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramGateway } from "../../src/channels/telegram-gateway";
import { ProactiveLedger } from "../../src/continuity/proactive-ledger";
import {
  insideAllowedHours,
  parseProactiveTriggerConfig,
  slotFor,
  type ProactiveTriggerConfig,
} from "../../src/continuity/proactive-trigger-config";
import {
  admitOccurrence,
  admitReservation,
  cancelsOnGeneration,
  fitsCap,
  generationIsCurrent,
  insideWindow,
  isDue,
  pastCooldown,
  settledAmount,
} from "../../src/continuity/proactive-trigger-rules";
import { ProactiveIdleTrigger, createOwnerActivityRecorder } from "../../src/continuity/proactive-trigger";

const HOUR = 3_600_000;
const SCOPE = { agentId: "eli", channel: "telegram:42" };
const RAW_CONFIG = {
  enabled: true,
  ...SCOPE,
  idleMs: 2 * HOUR,
  cooldownMs: 6 * HOUR,
  allowedHours: { start: "09:00", end: "21:00" },
  timezone: "America/Toronto",
  slot: "day",
  caps: { calls: 3, tokens: 3000, timeMs: 3_000_000 },
  perOccurrence: { calls: 1, tokens: 1000, timeMs: 1_000_000 },
};
// 10:00 local (EDT) on 2026-06-10.
const T0 = Date.UTC(2026, 5, 10, 14, 0);

function parsed(overrides: Record<string, unknown> = {}): ProactiveTriggerConfig {
  const res = parseProactiveTriggerConfig({ ...RAW_CONFIG, ...overrides });
  if (!res.ok || !res.enabled) throw new Error("config should parse");
  return res.config;
}

let dir: string;
let dbPath: string;
let ledger: ProactiveLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-proactive-trigger-"));
  dbPath = join(dir, "proactive.db");
  ledger = new ProactiveLedger(dbPath);
});

afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

function admit(config: ProactiveTriggerConfig, now: number, store = ledger) {
  const activity = store.ownerActivity(SCOPE.agentId, SCOPE.channel);
  return store.admitIdle(config, { ...SCOPE, observedGeneration: activity?.generation ?? 0, now });
}

function admitted(result: ReturnType<typeof admit>) {
  if (!result.admitted) throw new Error(`expected admission, got ${result.reason}`);
  return result;
}

describe("configuration", () => {
  test("absent or not-enabled config is off and arms no timer", () => {
    for (const raw of [undefined, null, {}, { ...RAW_CONFIG, enabled: false }]) {
      const armed: number[] = [];
      const trigger = new ProactiveIdleTrigger({ ledger, config: raw, timers: { setInterval: (_f, ms) => { armed.push(ms); return 1; }, clearInterval: () => {} } });
      trigger.start();
      expect(trigger.enabled).toBe(false);
      expect(armed).toEqual([]);
    }
  });

  test("an enabled but incomplete or invalid config fails closed", () => {
    const bad: Array<Record<string, unknown>> = [
      { timezone: "Not/AZone" },
      { timezone: undefined },
      { timezone: "" },
      { allowedHours: undefined },
      { allowedHours: { start: "09:00", end: "09:00" } },
      { allowedHours: { start: "9am", end: "21:00" } },
      { caps: undefined },
      { caps: { calls: 0, tokens: 3000, timeMs: 1000 } },
      { caps: { calls: Infinity, tokens: 3000, timeMs: 1000 } },
      { perOccurrence: { calls: 5, tokens: 1, timeMs: 1 } },
      { slot: "week" },
      { idleMs: 0 },
      { agentId: "" },
    ];
    for (const override of bad) {
      const res = parseProactiveTriggerConfig({ ...RAW_CONFIG, ...override });
      expect(res.ok).toBe(false);
      const armed: unknown[] = [];
      const trigger = new ProactiveIdleTrigger({ ledger, config: { ...RAW_CONFIG, ...override }, timers: { setInterval: () => { armed.push(1); return 1; }, clearInterval: () => {} } });
      trigger.start();
      expect(trigger.enabled).toBe(false);
      expect(trigger.refusal).not.toBeNull();
      expect(armed).toEqual([]);
      expect(trigger.tick().admitted).toBe(false);
    }
  });

  test("an enabled config arms exactly one timer and stop clears it", () => {
    const armed: number[] = [];
    const cleared: unknown[] = [];
    const trigger = new ProactiveIdleTrigger({ ledger, config: RAW_CONFIG, tickMs: 5000, timers: { setInterval: (_f, ms) => { armed.push(ms); return "h"; }, clearInterval: (h) => cleared.push(h) } });
    trigger.start();
    trigger.start();
    expect(armed).toEqual([5000]);
    trigger.stop();
    expect(cleared).toEqual(["h"]);
  });

  test("a disabled trigger leaves the ledger without owner activity or occurrences", () => {
    const record = createOwnerActivityRecorder({ ledger, config: undefined });
    record({ chatId: "42", senderId: "7", kind: "message" });
    expect(ledger.ownerActivity(SCOPE.agentId, SCOPE.channel)).toBeNull();
  });
});

describe("admission", () => {
  test("history before the first owner event is unknown, not idle", () => {
    const config = parsed();
    const res = admit(config, T0 + 100 * HOUR);
    expect(res).toMatchObject({ admitted: false, reason: "history-unknown" });
    expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).committed.calls).toBe(0);
  });

  test("not due, then due: admission reserves the budget in the same step", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    expect(admit(config, T0 + HOUR)).toMatchObject({ admitted: false, reason: "not-due" });
    const res = admitted(admit(config, T0 + 2 * HOUR));
    expect(res.candidate.state).toBe("pending");
    expect(res.candidate.ownerGeneration).toBe(1);
    expect(res.reservation).toEqual(config.perOccurrence);
    expect(ledger.reservation(res.candidate.occurrenceKey)).toMatchObject({ status: "reserved", calls: 1, tokens: 1000 });
    expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).reserved).toEqual(config.perOccurrence);
  });

  test("a duplicate tick reuses the key and reserves nothing more", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    const first = admitted(admit(config, T0 + 2 * HOUR));
    const second = admit(config, T0 + 2 * HOUR + 60_000);
    expect(second).toMatchObject({ admitted: false, reason: "duplicate" });
    expect(second.candidate?.occurrenceKey).toBe(first.candidate.occurrenceKey);
    expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).committed.calls).toBe(1);
  });

  test("two concurrent triggers on one database admit exactly one occurrence", async () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    const other = new ProactiveLedger(dbPath);
    try {
      const now = T0 + 3 * HOUR;
      const results = await Promise.all([
        Promise.resolve().then(() => admit(config, now, ledger)),
        Promise.resolve().then(() => admit(config, now, other)),
      ]);
      expect(results.filter((r) => r.admitted)).toHaveLength(1);
      expect(results.filter((r) => !r.admitted)[0]).toMatchObject({ reason: "duplicate" });
      expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).committed.calls).toBe(1);
    } finally {
      other.close();
    }
  });

  test("a stale observed generation is refused", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    ledger.recordOwnerActivity(SCOPE, T0 + 1000);
    expect(ledger.admitIdle(config, { ...SCOPE, observedGeneration: 1, now: T0 + 3 * HOUR })).toMatchObject({ admitted: false, reason: "stale-generation" });
    expect(ledger.admitIdle(config, { ...SCOPE, observedGeneration: 0, now: T0 + 3 * HOUR })).toMatchObject({ admitted: false, reason: "stale-generation" });
  });

  test("another agent or channel is out of scope", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    expect(ledger.admitIdle(config, { agentId: "other", channel: SCOPE.channel, observedGeneration: 1, now: T0 + 3 * HOUR })).toMatchObject({ reason: "scope-mismatch" });
    expect(ledger.admitIdle(config, { agentId: SCOPE.agentId, channel: "telegram:99", observedGeneration: 1, now: T0 + 3 * HOUR })).toMatchObject({ reason: "scope-mismatch" });
  });

  test("the cooldown holds across a new owner generation and survives a restart", () => {
    const config = parsed({ cooldownMs: 6 * HOUR });
    ledger.recordOwnerActivity(SCOPE, T0);
    admitted(admit(config, T0 + 2 * HOUR));
    ledger.recordOwnerActivity(SCOPE, T0 + 2 * HOUR + 1000);
    ledger.close();
    ledger = new ProactiveLedger(dbPath);
    expect(admit(config, T0 + 5 * HOUR)).toMatchObject({ admitted: false, reason: "cooldown" });
    admitted(admit(config, T0 + 2 * HOUR + 6 * HOUR));
  });

  test("outside the allowed hours nothing is admitted", () => {
    const config = parsed();
    // 02:00 local the next day: due, but outside 09:00-21:00.
    const night = Date.UTC(2026, 5, 11, 6, 0);
    ledger.recordOwnerActivity(SCOPE, night - 5 * HOUR);
    expect(admit(config, night)).toMatchObject({ admitted: false, reason: "outside-hours" });
    expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).committed.calls).toBe(0);
  });

  test("a window that wraps midnight works in the configured timezone", () => {
    const config = parsed({ allowedHours: { start: "22:00", end: "06:00" } });
    expect(insideAllowedHours(Date.UTC(2026, 5, 11, 3, 0), config)).toBe(true); // 23:00 local
    expect(insideAllowedHours(Date.UTC(2026, 5, 10, 14, 0), config)).toBe(false); // 10:00 local
  });

  test("daylight saving boundary: allowed hours and day slot follow the local clock", () => {
    // Toronto springs forward on 2026-03-08: 02:00 EST becomes 03:00 EDT.
    const config = parsed({ allowedHours: { start: "02:00", end: "03:30" } });
    const beforeJump = Date.UTC(2026, 2, 8, 6, 59); // 01:59 EST
    const afterJump = Date.UTC(2026, 2, 8, 7, 0); // 03:00 EDT
    const late = Date.UTC(2026, 2, 8, 7, 30); // 03:30 EDT
    expect(insideAllowedHours(beforeJump, config)).toBe(false);
    expect(insideAllowedHours(afterJump, config)).toBe(true);
    expect(insideAllowedHours(late, config)).toBe(false);
    // Fall back on 2026-11-01: 01:30 happens twice, and both are inside a 01:00-02:00 window.
    const fall = parsed({ allowedHours: { start: "01:00", end: "02:00" } });
    expect(insideAllowedHours(Date.UTC(2026, 10, 1, 5, 30), fall)).toBe(true); // 01:30 EDT
    expect(insideAllowedHours(Date.UTC(2026, 10, 1, 6, 30), fall)).toBe(true); // 01:30 EST
    expect(insideAllowedHours(Date.UTC(2026, 10, 1, 7, 30), fall)).toBe(false); // 02:30 EST
    // The day slot is the local date: 23:30 EST on the 7th and 00:30 EST on the 8th differ, 03:00 EDT matches.
    expect(slotFor(Date.UTC(2026, 2, 8, 4, 30), config)).toBe("day:2026-03-07");
    expect(slotFor(Date.UTC(2026, 2, 8, 5, 30), config)).toBe("day:2026-03-08");
    expect(slotFor(afterJump, config)).toBe("day:2026-03-08");
    // An admission across the jump: due at 03:00 EDT, inside the window.
    ledger.recordOwnerActivity(SCOPE, Date.UTC(2026, 2, 8, 4, 0)); // 23:00 EST on the 7th
    const hourly = parsed({ allowedHours: { start: "02:00", end: "03:30" }, idleMs: HOUR });
    admitted(admit(hourly, afterJump));
  });

  test("urgency has no way around the allowed hours: the decision takes no urgency input", () => {
    expect(admitOccurrence.length).toBe(8);
    expect(admitOccurrence(1, 1, 1, 1, 1, 0, 1, 0)).toBe(0);
  });

  test("a bad timezone reaching admission fails closed", () => {
    const config = { ...parsed(), timezone: "Not/AZone" } as ProactiveTriggerConfig;
    ledger.recordOwnerActivity(SCOPE, T0);
    expect(admit(config, T0 + 3 * HOUR)).toMatchObject({ admitted: false, reason: "invalid-timezone" });
    expect(insideAllowedHours(T0, config)).toBe(false);
  });

  test("corrupt ingress history (no timestamp) is not idle", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    const raw = new (require("bun:sqlite").Database)(dbPath);
    raw.run("UPDATE proactive_owner_activity SET generation = 0");
    raw.close();
    expect(admit(config, T0 + 5 * HOUR)).toMatchObject({ admitted: false, reason: "history-unknown" });
  });

  test("the trigger ticks through the real ledger and reports one admission", () => {
    let now = T0;
    const seen: string[] = [];
    const trigger = new ProactiveIdleTrigger({ ledger, config: RAW_CONFIG, clock: { now: () => now }, onAdmitted: (r) => seen.push(r.candidate.occurrenceKey) });
    const record = createOwnerActivityRecorder({ ledger, config: RAW_CONFIG, clock: { now: () => now } });
    record({ chatId: "99", senderId: "7", kind: "message" });
    expect(ledger.ownerActivity(SCOPE.agentId, SCOPE.channel)).toBeNull();
    record({ chatId: "42", senderId: "7", kind: "message" });
    now = T0 + 3 * HOUR;
    expect(trigger.tick().admitted).toBe(true);
    expect(trigger.tick().admitted).toBe(false);
    expect(seen).toHaveLength(1);
  });
});

describe("owner generation and cancellation", () => {
  test("a new owner generation cancels the pending occurrence and releases its reservation", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    const res = admitted(admit(config, T0 + 3 * HOUR));
    const key = res.candidate.occurrenceKey;
    const next = ledger.recordOwnerActivity(SCOPE, T0 + 3 * HOUR + 1000);
    expect(next).toEqual({ generation: 2, cancelled: [key] });
    expect(ledger.get(key)).toMatchObject({ state: "cancelled", outcome: "cancelled" });
    expect(ledger.get(key)?.terminalAt).not.toBeNull();
    expect(ledger.reservation(key)).toMatchObject({ status: "settled", settleReason: "cancelled", spent: { calls: 0, tokens: 0, timeMs: 0 } });
    expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).committed).toEqual({ calls: 0, tokens: 0, timeMs: 0 });
    expect(ledger.claim(key, "preparation", { now: T0 + 4 * HOUR, leaseMs: 1000 })).toEqual({ ok: false, reason: "terminal" });
  });

  test("a cancelled occurrence is never revived by a restart, a recovery pass or a repeat tick", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    const key = admitted(admit(config, T0 + 3 * HOUR)).candidate.occurrenceKey;
    ledger.recordOwnerActivity(SCOPE, T0 + 3 * HOUR + 1000);
    ledger.close();
    ledger = new ProactiveLedger(dbPath);
    expect(ledger.recoverExpired(T0 + 100 * HOUR)).toEqual([]);
    expect(ledger.get(key)?.state).toBe("cancelled");
    expect(ledger.claim(key, "preparation", { now: T0 + 100 * HOUR, leaseMs: 1000 })).toMatchObject({ ok: false });
    expect(ledger.cancelOccurrence(key, T0 + 100 * HOUR)).toEqual({ ok: false, reason: "terminal" });
    expect(ledger.prune(T0 + 100 * HOUR)).toBe(0);
  });

  test("cancelling a run that was claimed counts the reservation as spent unless usage is reported", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    const key = admitted(admit(config, T0 + 3 * HOUR)).candidate.occurrenceKey;
    const claim = ledger.claim(key, "preparation", { now: T0 + 3 * HOUR, leaseMs: 60_000 });
    expect(claim.ok).toBe(true);
    const cancelled = ledger.cancelOccurrence(key, T0 + 3 * HOUR + 1000);
    expect(cancelled.ok).toBe(true);
    expect(ledger.reservation(key)?.spent).toEqual({ calls: 1, tokens: 1000, timeMs: 1_000_000 });
    expect(ledger.activeClaim(key, "preparation")).toBeNull();
  });

  test("a reported usage is charged and the rest of the reservation is released", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    const key = admitted(admit(config, T0 + 3 * HOUR)).candidate.occurrenceKey;
    const claim = ledger.claim(key, "preparation", { now: T0 + 3 * HOUR, leaseMs: 60_000 });
    if (!claim.ok) throw new Error("claim");
    const settled = ledger.settlePreparation(key, claim.claim.generation, "failed", T0 + 3 * HOUR + 10, { calls: 1, tokens: 400, timeMs: 5000 });
    expect(settled.ok).toBe(true);
    expect(ledger.reservation(key)?.spent).toEqual({ calls: 1, tokens: 400, timeMs: 5000 });
    expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).committed).toEqual({ calls: 1, tokens: 400, timeMs: 5000 });
  });

  test("a failed preparation without a usage report counts as spent in full, and an over-report is capped", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    const key = admitted(admit(config, T0 + 3 * HOUR)).candidate.occurrenceKey;
    const claim = ledger.claim(key, "preparation", { now: T0 + 3 * HOUR, leaseMs: 60_000 });
    if (!claim.ok) throw new Error("claim");
    ledger.settlePreparation(key, claim.claim.generation, "failed", T0 + 3 * HOUR + 10);
    expect(ledger.reservation(key)?.spent).toEqual({ calls: 1, tokens: 1000, timeMs: 1_000_000 });
    const second = parsed();
    ledger.recordOwnerActivity(SCOPE, T0 + 20 * HOUR);
    const key2 = admitted(admit(second, T0 + 30 * HOUR)).candidate.occurrenceKey;
    const claim2 = ledger.claim(key2, "preparation", { now: T0 + 30 * HOUR, leaseMs: 60_000 });
    if (!claim2.ok) throw new Error("claim");
    ledger.settlePreparation(key2, claim2.claim.generation, "silent", T0 + 30 * HOUR + 10, { calls: 9, tokens: 9999, timeMs: 9e9 });
    expect(ledger.reservation(key2)?.spent).toEqual({ calls: 1, tokens: 1000, timeMs: 1_000_000 });
  });

  test("a crashed run's reservation is counted as spent and the occurrence ends failed", () => {
    const config = parsed();
    ledger.recordOwnerActivity(SCOPE, T0);
    const key = admitted(admit(config, T0 + 3 * HOUR)).candidate.occurrenceKey;
    ledger.claim(key, "preparation", { now: T0 + 3 * HOUR, leaseMs: 1000 });
    ledger.close();
    ledger = new ProactiveLedger(dbPath);
    expect(ledger.recoverExpired(T0 + 4 * HOUR)).toHaveLength(1);
    expect(ledger.get(key)).toMatchObject({ state: "failed", outcome: "failed" });
    expect(ledger.reservation(key)).toMatchObject({ status: "settled", settleReason: "crashed", spent: { calls: 1, tokens: 1000, timeMs: 1_000_000 } });
    expect(ledger.claim(key, "preparation", { now: T0 + 5 * HOUR, leaseMs: 1000 })).toEqual({ ok: false, reason: "terminal" });
  });
});

describe("budget caps", () => {
  test("caps hold across restarts and exhaustion reserves nothing", () => {
    const config = parsed({ cooldownMs: 1, allowedHours: { start: "00:00", end: "23:59" } });
    let now = T0;
    const keys: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      ledger.recordOwnerActivity(SCOPE, now);
      now += 3 * HOUR;
      const key = admitted(admit(config, now)).candidate.occurrenceKey;
      keys.push(key);
      const claim = ledger.claim(key, "preparation", { now, leaseMs: 60_000 });
      if (!claim.ok) throw new Error("claim");
      ledger.settlePreparation(key, claim.claim.generation, "silent", now + 1);
      ledger.close();
      ledger = new ProactiveLedger(dbPath);
      now += 1000;
    }
    expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).committed.calls).toBe(3);
    ledger.recordOwnerActivity(SCOPE, now);
    now += 3 * HOUR;
    const blocked = admit(config, now);
    expect(blocked).toMatchObject({ admitted: false, reason: "budget-exhausted" });
    expect(blocked.candidate).toMatchObject({ state: "budget_blocked", outcome: "budget_blocked" });
    expect(ledger.reservation(blocked.candidate!.occurrenceKey)).toBeNull();
    expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).committed.calls).toBe(3);
    // The same tick again is a duplicate, and a restart changes nothing.
    ledger.close();
    ledger = new ProactiveLedger(dbPath);
    expect(admit(config, now + 1000)).toMatchObject({ admitted: false, reason: "duplicate" });
    expect(ledger.budgetTotals(SCOPE.agentId, SCOPE.channel).committed.calls).toBe(3);
  });

  test("retention of terminal occurrences does not refill the cap", () => {
    const small = new ProactiveLedger(join(dir, "small.db"), { retentionMs: 1 });
    try {
      const config = parsed({ caps: { calls: 1, tokens: 1000, timeMs: 1_000_000 } });
      small.recordOwnerActivity(SCOPE, T0);
      const key = admitted(admit(config, T0 + 3 * HOUR, small)).candidate.occurrenceKey;
      small.recordOwnerActivity(SCOPE, T0 + 3 * HOUR + 1);
      expect(small.get(key)?.state).toBe("cancelled");
      small.recordOwnerActivity(SCOPE, T0 + 4 * HOUR);
      small.prune(T0 + 500 * HOUR);
      expect(small.get(key)).toBeNull();
      small.recordOwnerActivity(SCOPE, T0 + 500 * HOUR);
      // A cancelled, never-claimed occurrence released its reservation, so a new one still fits.
      expect(admit(config, T0 + 503 * HOUR, small).admitted).toBe(true);
    } finally {
      small.close();
    }
  });

  test("the budget is its own store: the shared activation layer limits are not read", () => {
    const tables = ledger.schemaObjects();
    expect(tables).toContain("proactive_budget");
    expect(tables.some((name) => name.startsWith("activation_"))).toBe(false);
  });
});

describe("owner ingress at the Telegram gateway", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  async function gateway(owners: string[]) {
    const events: Array<{ chatId: string; senderId: string; kind: string }> = [];
    const gw = new TelegramGateway({
      botToken: "123:test",
      webhookSecret: "secret",
      ownerSenderIds: owners,
      onOwnerActivity: (e) => events.push(e),
      sessionOptions: { log: () => {} },
    });
    await gw.stop();
    return { gw, events };
  }

  const post = (gw: TelegramGateway, update: Record<string, unknown>) =>
    gw.handleWebhook(new Request("http://127.0.0.1/hook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "secret", "content-type": "application/json" },
      body: JSON.stringify(update),
    }));

  const message = (id: number, from: number, extra: Record<string, unknown> = {}) => ({
    update_id: id,
    message: { message_id: id, from: { id: from, first_name: "x" }, chat: { id: 42, type: "private" }, text: "hi", ...extra },
  });

  test("an owner message counts, a non-owner message does not", async () => {
    const { gw, events } = await gateway(["7"]);
    await post(gw, message(1, 7));
    await post(gw, message(2, 8));
    expect(events).toEqual([{ chatId: "42", senderId: "7", kind: "message" }]);
  });

  test("a forwarded owner message does not count", async () => {
    const { gw, events } = await gateway(["7"]);
    await post(gw, message(1, 7, { forward_from: { id: 99 } }));
    expect(events).toEqual([]);
  });

  test("an empty owner allowlist counts nothing", async () => {
    const { gw, events } = await gateway([]);
    await post(gw, message(1, 7));
    expect(events).toEqual([]);
  });

  test("an owner callback counts, a non-owner callback does not", async () => {
    const { gw, events } = await gateway(["7"]);
    const press = (id: string, from: number) => ({
      update_id: 10,
      callback_query: { id, from: { id: from, first_name: "x" }, message: { message_id: 5, chat: { id: 42, type: "private" } }, data: "noop" },
    });
    await post(gw, press("c1", 7));
    await post(gw, press("c2", 8));
    await Bun.sleep(50);
    expect(events).toEqual([{ chatId: "42", senderId: "7", kind: "callback" }]);
  });

  test("a throwing hook never breaks the chat", async () => {
    const gw = new TelegramGateway({
      botToken: "123:test",
      webhookSecret: "secret",
      ownerSenderIds: ["7"],
      onOwnerActivity: () => { throw new Error("boom"); },
      sessionOptions: { log: () => {} },
    });
    await gw.stop();
    const res = await post(gw, message(1, 7));
    expect(res.status).toBe(200);
  });
});

describe("trigger rules and laws (gdp-wired)", () => {
  test("rule spot checks", () => {
    expect(isDue(0, 100, 0, 10)).toBe(0);
    expect(isDue(1, 9, 0, 10)).toBe(0);
    expect(isDue(1, 10, 0, 10)).toBe(1);
    expect(pastCooldown(5, 6)).toBe(0);
    expect(pastCooldown(6, 6)).toBe(1);
    expect(insideWindow(60, 60, 120)).toBe(1);
    expect(insideWindow(120, 60, 120)).toBe(0);
    expect(insideWindow(10, 1320, 360)).toBe(1);
    expect(insideWindow(700, 1320, 360)).toBe(0);
    expect(fitsCap(2, 1, 3)).toBe(1);
    expect(fitsCap(3, 1, 3)).toBe(0);
    expect(admitReservation(1, 1, 0)).toBe(0);
    expect(generationIsCurrent(0, 0)).toBe(0);
    expect(generationIsCurrent(2, 2)).toBe(1);
    expect(cancelsOnGeneration(0, 1, 2)).toBe(1);
    expect(cancelsOnGeneration(2, 1, 2)).toBe(0);
    expect(settledAmount(10, 4, 1)).toBe(4);
    expect(settledAmount(10, 40, 1)).toBe(10);
    expect(settledAmount(10, 0, 0)).toBe(10);
  });

  const bin = join("node_modules", ".bin", "gdp-wired");
  const root = join(import.meta.dir, "..", "..");
  const check = (file: string) => {
    const run = Bun.spawnSync([bin, "check", "--no-propose", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };
  const installed = existsSync(join(root, bin));

  test.skipIf(!installed)("the real admission and budget rules prove all 42 stated laws", () => {
    const res = check("src/continuity/proactive-trigger-rules.ts");
    expect(res.out).toContain("42 of 42 stated laws proven");
    expect(res.code).toBe(0);
  }, 120_000);

  test.skipIf(!installed)("negative control: an admission that skips a condition and a charge past the reservation are refused", () => {
    const res = check("test/fixtures/gdp/proactive-trigger-broken.ts");
    expect(res.out).toContain("broken");
    expect(res.code).toBe(1);
  }, 120_000);
});
