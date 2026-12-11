/**
 * Daily budget caps (anima #30): config, the operator-local day, the once-per-day warning,
 * the downgrade in ModeRouter and the pause of autonomous ticks. In-memory databases and
 * temp directories only.
 */

import { test, expect, describe, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BudgetConfigError,
  BudgetGuard,
  budgetDay,
  cheapestCandidate,
  orderByCost,
  approveBudget,
  fileApprovalReader,
  readBudgetApprovals,
  recordBudgetApproval,
  createBudgetGuard,
  ledgerSpendReader,
  parseBudgetBlock,
  resolveBudget,
  type BudgetDecision,
  type BudgetSettings,
} from "../../src/cost/budget";
import { TokenLedger } from "../../src/cost/ledger";
import type { ModelPrice, PricingConfig } from "../../src/cost/pricing";
import { ModeRouter } from "../../src/providers/router";
import { CircuitBreaker } from "../../src/providers/circuit-breaker";
import { ProviderError, type Provider, type ProviderRequest, type ProviderResponse } from "../../src/providers/interface";
import type { ModeMap } from "../../src/config/types";
import { ConfigValidationError, loadRoomConfig } from "../../src/config/types";
import { TickRunner, ObservationStore, createSharedAutonomousProviders, type AgentConfig } from "../../src/continuity/reflection-engine";

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NY = "America/New_York";
const settings = (over: Partial<BudgetSettings> = {}): BudgetSettings => ({ dailyUsd: 10, warnAt: 0.8, onExceed: "request", downgradeTo: [], timeZone: NY, ...over });

describe("budget config", () => {
  test("a block parses each field and rejects a wrong one with its path", () => {
    expect(parseBudgetBlock({ dailyUsd: 5, warnAt: 0.5, onExceed: "pause", timeZone: "Europe/Berlin" })).toEqual({ dailyUsd: 5, warnAt: 0.5, onExceed: "pause", timeZone: "Europe/Berlin" });
    expect(parseBudgetBlock(undefined)).toBeUndefined();
    expect(() => parseBudgetBlock({ dailyUsd: -1 })).toThrow(BudgetConfigError);
    expect(() => parseBudgetBlock({ warnAt: 1.5 })).toThrow("budget.warnAt");
    expect(() => parseBudgetBlock({ onExceed: "stop" })).toThrow("budget.onExceed");
    expect(parseBudgetBlock({ onExceed: "downgrade", downgradeTo: ["mid@claude"] })).toEqual({ onExceed: "downgrade", downgradeTo: ["mid@claude"] });
    expect(() => parseBudgetBlock({ downgradeTo: ["mid"] })).toThrow("budget.downgradeTo");
    expect(() => parseBudgetBlock({ downgradeTo: "mid@claude" })).toThrow("budget.downgradeTo");
    expect(() => parseBudgetBlock({ timeZone: "Mars/Olympus" })).toThrow("budget.timeZone");
  });

  test("the agent's fields override the colony default one by one; no dailyUsd means no budget", () => {
    expect(resolveBudget(undefined, { warnAt: 0.5 })).toBeUndefined();
    expect(resolveBudget({ onExceed: "downgrade" }, { dailyUsd: 3, warnAt: 0.5, downgradeTo: ["mid@claude"] })).toEqual({ dailyUsd: 3, warnAt: 0.5, onExceed: "downgrade", downgradeTo: ["mid@claude"], timeZone: NY });
    // The default at the cap is to ask the owner for more budget.
    expect(resolveBudget({ dailyUsd: 1 }, undefined)).toEqual({ dailyUsd: 1, warnAt: 0.8, onExceed: "request", downgradeTo: [], timeZone: NY });
  });

  test("a room config carries its budget block, and an invalid one fails validation", () => {
    const room = (budget: string) => `
identity:
  name: bruno
  label: Bruno
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
${budget}`;
    expect(loadRoomConfig(room("budget:\n  dailyUsd: 2\n  onExceed: pause\n")).budget).toEqual({ dailyUsd: 2, onExceed: "pause" });
    expect(loadRoomConfig(room("")).budget).toBeUndefined();
    expect(() => loadRoomConfig(room("budget:\n  onExceed: stop\n"))).toThrow(ConfigValidationError);
  });
});

describe("budget day", () => {
  test("the day starts at the operator's local midnight, not UTC midnight", () => {
    // 2026-12-11 03:00 UTC is still 2026-12-10 in New York (UTC-5).
    expect(budgetDay(Date.parse("2026-12-11T03:00:00Z"), NY)).toEqual({ key: "2026-12-10", since: "2026-12-10T05:00:00.000Z", until: "2026-12-11T05:00:00.000Z" });
    expect(budgetDay(Date.parse("2026-12-11T05:00:00Z"), NY).key).toBe("2026-12-11");
  });

  test("a DST day is 23 or 25 hours and the zone is configurable", () => {
    const spring = budgetDay(Date.parse("2026-03-08T12:00:00Z"), NY);
    expect(Date.parse(spring.until) - Date.parse(spring.since)).toBe(23 * 3600_000);
    const fall = budgetDay(Date.parse("2026-11-01T12:00:00Z"), NY);
    expect(Date.parse(fall.until) - Date.parse(fall.since)).toBe(25 * 3600_000);
    expect(budgetDay(Date.parse("2026-12-11T03:00:00Z"), "UTC")).toEqual({ key: "2026-12-11", since: "2026-12-11T00:00:00.000Z", until: "2026-12-12T00:00:00.000Z" });
  });

  test("when a DST change skips 00:00, the day starts at the first local instant of the date", () => {
    // Santiago jumps from 00:00 to 01:00 on 2024-09-08, so Sep 7 keeps its last hour.
    const SCL = "America/Santiago";
    expect(budgetDay(Date.parse("2024-09-07T12:00:00Z"), SCL)).toEqual({ key: "2024-09-07", since: "2024-09-07T04:00:00.000Z", until: "2024-09-08T04:00:00.000Z" });
    expect(budgetDay(Date.parse("2024-09-08T12:00:00Z"), SCL)).toEqual({ key: "2024-09-08", since: "2024-09-08T04:00:00.000Z", until: "2024-09-09T03:00:00.000Z" });
    // The last real hour of Sep 7 belongs to Sep 7.
    expect(budgetDay(Date.parse("2024-09-08T03:30:00Z"), SCL).key).toBe("2024-09-07");
    expect(budgetDay(Date.parse("2026-03-08T12:00:00Z"), "America/Havana").since).toBe("2026-03-08T05:00:00.000Z");
    // Falling back from 00:00 to 23:00 makes Apr 6 a 25-hour day that ends at the one local midnight.
    const fall = budgetDay(Date.parse("2024-04-06T12:00:00Z"), SCL);
    expect(fall).toEqual({ key: "2024-04-06", since: "2024-04-06T03:00:00.000Z", until: "2024-04-07T04:00:00.000Z" });
  });
});

describe("BudgetGuard", () => {
  function guardWith(spentRef: { usd: number }, clock: { ms: number }, over: Partial<BudgetSettings> = {}) {
    const notices: string[] = [];
    const logs: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    const windows: Array<{ since: string; until: string }> = [];
    const guard = new BudgetGuard({
      budgetFor: (agent) => (agent === "bruno" ? settings(over) : undefined),
      spend: (_agent, since, until) => { windows.push({ since, until }); return spentRef.usd; },
      now: () => clock.ms,
      notify: (text) => { notices.push(text); },
      log: (_level, msg, fields) => { logs.push({ msg, fields }); },
    });
    return { guard, notices, logs, windows };
  }

  test("a fake ledger at 80% emits one warning per day", async () => {
    const spent = { usd: 8 };
    const clock = { ms: Date.parse("2026-12-10T15:00:00Z") };
    const { guard, notices, windows } = guardWith(spent, clock);

    expect((await guard.check("bruno")).state).toBe("warn");
    expect((await guard.check("bruno")).state).toBe("warn");
    clock.ms += 3600_000;
    await guard.check("bruno");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("80%");
    expect(windows[0]).toEqual({ since: "2026-12-10T05:00:00.000Z", until: "2026-12-11T05:00:00.000Z" });

    // The next operator-local day warns again.
    clock.ms = Date.parse("2026-12-11T15:00:00Z");
    await guard.check("bruno");
    expect(notices).toHaveLength(2);
  });

  test("a warn notice does not hide the cap notice later the same day", async () => {
    const spent = { usd: 4.2 };
    const clock = { ms: Date.parse("2026-12-10T15:00:00Z") };
    const { guard, notices } = guardWith(spent, clock, { dailyUsd: 5 });

    expect((await guard.check("bruno")).state).toBe("warn");
    spent.usd = 5.5;
    expect((await guard.check("bruno")).state).toBe("exceeded");
    await guard.check("bruno");
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain("84%");
    expect(notices[1]).toContain("reached its daily cap");
  });

  test("below warnAt nothing is sent; at the cap the decision names the action", async () => {
    const spent = { usd: 7.99 };
    const clock = { ms: Date.parse("2026-12-10T15:00:00Z") };
    const { guard, notices } = guardWith(spent, clock, { onExceed: "pause" });
    expect(await guard.check("bruno")).toMatchObject({ state: "ok", spentUsd: 7.99, dailyUsd: 10, day: "2026-12-10" });
    expect(notices).toHaveLength(0);

    spent.usd = 10;
    expect(await guard.check("bruno")).toMatchObject({ state: "exceeded", action: "pause" });
    expect(await guard.isPaused("bruno")).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("daily cap");
  });

  test("at the cap the default asks for more budget, and an approval raises the cap for that day", async () => {
    const spent = { usd: 10.5 };
    const clock = { ms: Date.parse("2026-12-10T15:00:00Z") };
    const approvals = new Map<string, number>();
    const notices: string[] = [];
    const guard = new BudgetGuard({
      budgetFor: () => settings(),
      spend: () => spent.usd,
      approved: (agent, day) => approvals.get(`${agent}:${day}`) ?? 0,
      now: () => clock.ms,
      notify: (text) => { notices.push(text); },
      log: () => {},
    });

    expect(await guard.check("bruno")).toMatchObject({ state: "exceeded", action: "request", capUsd: 10 });
    expect(await guard.isPaused("bruno")).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("anima budget approve bruno <usd>");

    approvals.set("bruno:2026-12-10", 5);
    expect(await guard.check("bruno")).toMatchObject({ state: "ok", approvedUsd: 5, capUsd: 15 });
    expect(await guard.isPaused("bruno")).toBe(false);

    // Spending through the raised cap asks again; the next day starts from the configured cap.
    spent.usd = 15;
    expect(await guard.check("bruno")).toMatchObject({ state: "exceeded", action: "request", capUsd: 15 });
    expect(notices.filter((n) => n.includes("reached its daily cap"))).toHaveLength(2);
    clock.ms = Date.parse("2026-12-11T15:00:00Z");
    expect(await guard.check("bruno")).toMatchObject({ state: "exceeded", approvedUsd: 0, capUsd: 10 });
  });

  test("downgrade keeps going only on the listed models; with no list it asks for budget instead", async () => {
    const logs: string[] = [];
    const listed = new BudgetGuard({ budgetFor: () => settings({ onExceed: "downgrade", downgradeTo: ["mid@claude"] }), spend: () => 11, log: () => {} });
    expect(await listed.check("bruno")).toMatchObject({ state: "exceeded", action: "downgrade", downgradeTo: ["mid@claude"] });
    expect(await listed.isPaused("bruno")).toBe(false);

    const unlisted = new BudgetGuard({ budgetFor: () => settings({ onExceed: "downgrade" }), spend: () => 11, log: (_l, msg) => { logs.push(msg); } });
    expect(await unlisted.check("bruno")).toMatchObject({ state: "exceeded", action: "request" });
    expect(await unlisted.isPaused("bruno")).toBe(true);
    expect(logs.filter((m) => m.includes("no downgradeTo list"))).toHaveLength(1);
  });

  test("every state change is logged once; an unbudgeted agent is never read", async () => {
    const spent = { usd: 1 };
    const clock = { ms: Date.parse("2026-12-10T15:00:00Z") };
    const { guard, logs, windows } = guardWith(spent, clock);
    await guard.check("bruno");
    await guard.check("bruno");
    spent.usd = 9;
    await guard.check("bruno");
    spent.usd = 12;
    await guard.check("bruno");
    const changes = logs.filter((l) => l.msg === "budget state changed").map((l) => l.fields?.state);
    expect(changes).toEqual(["ok", "warn", "exceeded"]);

    const before = windows.length;
    expect(await guard.check("lena")).toEqual({ agentId: "lena", state: "unbudgeted", spentUsd: 0 });
    expect(windows.length).toBe(before);
  });

  test("a spend that cannot be read counts as within budget and is logged", async () => {
    const logs: string[] = [];
    const guard = new BudgetGuard({
      budgetFor: () => settings({ onExceed: "pause" }),
      spend: () => { throw new Error("database is locked"); },
      log: (_level, msg) => { logs.push(msg); },
    });
    expect((await guard.check("bruno")).state).toBe("ok");
    expect(await guard.isPaused("bruno")).toBe(false);
    expect(logs).toContain("budget spend could not be read; treating as within budget");
  });

  test("a failed notice is logged and does not throw", async () => {
    const logs: string[] = [];
    const guard = new BudgetGuard({
      budgetFor: () => settings(),
      spend: () => 9,
      notify: () => { throw new Error("telegram down"); },
      log: (_level, msg) => { logs.push(msg); },
    });
    expect((await guard.check("bruno")).state).toBe("warn");
    expect(logs).toContain("budget notice failed");
  });
});

describe("spend from the cost ledger", () => {
  test("only the agent's calls inside the window are priced", () => {
    const db = new Database(":memory:");
    const ledger = new TokenLedger(db);
    const prices: PricingConfig = { claude: { default: { input: 3, output: 15 } } };
    const base = { sessionId: "s1", backend: "claude", latencyMs: 10, status: "ok" as const, coverage: "complete" as const };
    const detail = [{ model: "m", inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }];
    ledger.recordCall({ ...base, callId: "in", agentId: "bruno", startedAt: "2026-12-10T12:00:00.000Z", details: detail });
    ledger.recordCall({ ...base, callId: "before", agentId: "bruno", startedAt: "2026-12-10T04:59:59.000Z", details: detail });
    ledger.recordCall({ ...base, callId: "other", agentId: "lena", startedAt: "2026-12-10T12:00:00.000Z", details: detail });
    const spend = ledgerSpendReader(db, { loadPricing: () => prices });
    expect(spend("bruno", "2026-12-10T05:00:00.000Z", "2026-12-11T05:00:00.000Z")).toBe(3);
  });
});

describe("createBudgetGuard", () => {
  test("approve adds budget for the agent's own day in the approvals file, read on the next check", async () => {
    const rooms = tmp("anima-budget-rooms-");
    mkdirSync(join(rooms, "bruno"));
    writeFileSync(join(rooms, "bruno", "config.yaml"), "budget:\n  dailyUsd: 2\n  timeZone: America/Los_Angeles\n");
    const colonyPath = join(rooms, "budget.yaml");
    const approvalsPath = join(rooms, "approvals", "budget-approvals.json");
    // 06:00 UTC is still Dec 9 in Los Angeles.
    const now = Date.parse("2026-12-10T06:00:00Z");
    const first = await approveBudget({ agent: "bruno", usd: 3, roomsDir: rooms, colonyPath, approvalsPath, now });
    expect(first).toEqual({ day: "2026-12-09", dailyUsd: 2, approvedUsd: 3, capUsd: 5 });
    expect((await approveBudget({ agent: "bruno", usd: 1.5, roomsDir: rooms, colonyPath, approvalsPath, now })).capUsd).toBe(6.5);
    expect(readBudgetApprovals(approvalsPath)).toHaveLength(2);

    const guard = await createBudgetGuard({ roomsDir: rooms, colonyPath, spend: () => 4, approved: fileApprovalReader(approvalsPath), now: () => now, log: () => {} });
    expect(await guard!.check("bruno")).toMatchObject({ state: "ok", capUsd: 6.5 });
    await expect(approveBudget({ agent: "lena", usd: 1, roomsDir: rooms, colonyPath, approvalsPath, now })).rejects.toThrow("no daily budget");
    expect(() => recordBudgetApproval(approvalsPath, { agent: "bruno", day: "2026-12-09", usd: 0, at: "" })).toThrow(BudgetConfigError);
  });

  test("no dailyUsd anywhere means no guard", async () => {
    const rooms = tmp("anima-budget-rooms-");
    mkdirSync(join(rooms, "bruno"));
    writeFileSync(join(rooms, "bruno", "config.yaml"), "identity:\n  name: bruno\n");
    expect(await createBudgetGuard({ roomsDir: rooms, colonyPath: join(rooms, "missing.yaml"), spend: () => 0 })).toBeUndefined();
  });

  test("a room block overrides the colony default; an invalid room block is ignored and logged", async () => {
    const rooms = tmp("anima-budget-rooms-");
    for (const agent of ["bruno", "lena", "mira"]) mkdirSync(join(rooms, agent));
    writeFileSync(join(rooms, "bruno", "config.yaml"), "budget:\n  dailyUsd: 1\n  onExceed: downgrade\n  downgradeTo: [mid@claude]\n");
    writeFileSync(join(rooms, "lena", "config.yaml"), "identity:\n  name: lena\n");
    writeFileSync(join(rooms, "mira", "config.yaml"), "budget:\n  onExceed: stop\n");
    const colonyPath = join(rooms, "budget.yaml");
    writeFileSync(colonyPath, "budget:\n  dailyUsd: 5\n  onExceed: pause\n");
    const logs: string[] = [];
    const guard = await createBudgetGuard({ roomsDir: rooms, colonyPath, spend: () => 2, approved: () => 0, log: (_l, msg) => { logs.push(msg); } });
    expect(guard).toBeDefined();
    expect(await guard!.check("bruno")).toMatchObject({ state: "exceeded", action: "downgrade", dailyUsd: 1 });
    expect(await guard!.check("lena")).toMatchObject({ state: "ok", dailyUsd: 5 });
    expect(await guard!.check("mira")).toMatchObject({ state: "ok", dailyUsd: 5 });
    expect(logs).toContain("room budget ignored");
  });
});

// --- ModeRouter downgrade ---

function makeRegistry(providers: Array<{ id: string; models: string[] }>) {
  const map = new Map<string, any>();
  for (const p of providers) {
    map.set(p.id, { id: p.id, label: p.id, baseUrl: "https://mock.local/v1", api: "openai-completions", apiKey: "mock-key", models: p.models.map((id) => ({ id })) });
  }
  return {
    get: (id: string) => map.get(id),
    list: () => [...map.values()],
    resolve: (ref: string) => {
      const at = ref.lastIndexOf("@");
      const provider = map.get(ref.slice(at + 1));
      const model = provider?.models.find((m: any) => m.id === ref.slice(0, at));
      if (!provider || !model) throw new Error(`unknown ref ${ref}`);
      return { provider, model };
    },
  };
}

const PRICE_TABLE: Record<string, ModelPrice> = {
  "big@claude": { input: 5, output: 25 },
  "mid@claude": { input: 3, output: 15 },
  "small@minimax": { input: 0.3, output: 1.2 },
};
const priceOf = (provider: string, model: string) => PRICE_TABLE[`${model}@${provider}`] ?? { input: 100, output: 100 };

function recordingFactory(calls: string[]) {
  return (providerId: string): Provider => ({
    name: providerId,
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      calls.push(`${req.model}@${providerId}`);
      return { message: { role: "assistant", content: "ok" } };
    },
  });
}

const EMPTY: ModeMap = { chatting: [], programming: [], image: [], private: [], philosophy: [], creative: [] };

describe("ModeRouter at the budget cap", () => {
  const breakerPaths: string[] = [];
  afterEach(() => {
    for (const p of breakerPaths.splice(0)) for (const f of [p, `${p}.tmp`]) if (existsSync(f)) unlinkSync(f);
  });
  const registry = () => makeRegistry([{ id: "claude", models: ["big", "mid", "lite"] }, { id: "minimax", models: ["small"] }]) as any;
  function router(decision: Partial<BudgetDecision>, calls: string[], checks: string[], opts: { chain?: boolean; failing?: string[] } = {}) {
    const breakerPath = join(tmpdir(), `anima-budget-breaker-${crypto.randomUUID()}.json`);
    breakerPaths.push(breakerPath);
    const failing = new Set(opts.failing ?? []);
    return new ModeRouter(registry(), { ...EMPTY, chatting: ["big@claude", "mid@claude", "lite@claude"], creative: ["small@minimax"] }, {
      ...(opts.chain === false ? {} : { providerConfig: { type: "claude", model: "big", retry: 1, fallback: [{ type: "claude", model: "mid", retry: 1 }, { type: "claude", model: "lite", retry: 1 }] } }),
      breaker: new CircuitBreaker(breakerPath),
      createProvider: (providerId: string): Provider => ({
        name: providerId,
        async query(req: ProviderRequest): Promise<ProviderResponse> {
          const ref = `${req.model}@${providerId}`;
          calls.push(ref);
          if (failing.has(ref)) throw new ProviderError("SERVER_ERROR", providerId, "transient");
          return { message: { role: "assistant", content: "ok" } };
        },
      }),
      meter: { ledger: { recordCall() {} } },
      priceOf,
      budget: { check: (agentId) => { checks.push(agentId); return { agentId, state: "ok", spentUsd: 0, ...decision } as BudgetDecision; } },
    });
  }
  const req = (): ProviderRequest => ({ messages: [{ role: "user", content: "hi" }], agent: "bruno", mode: "auto" });
  // lite@claude is cheapest in the route, but the owner only vouched for mid and big.
  const downgrade = { state: "exceeded" as const, action: "downgrade" as const, downgradeTo: ["mid@claude", "big@claude", "small@minimax"] };

  test("over the cap with request or pause, the call is refused and no model is used", async () => {
    for (const action of ["request", "pause"] as const) {
      const calls: string[] = [], checks: string[] = [];
      const err = await router({ state: "exceeded", action }, calls, checks).query(req(), "chatting").catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).code).toBe("QUOTA_EXHAUSTED");
      expect(calls).toEqual([]);
      expect(checks).toEqual(["bruno"]);
    }
  });

  test("downgrade uses only the listed models of the request's own route, cheapest first", async () => {
    const calls: string[] = [], checks: string[] = [];
    await router(downgrade, calls, checks).query(req(), "chatting");
    // lite is cheaper but not listed; small is listed and cheaper but outside the route.
    expect(calls).toEqual(["mid@claude"]);
  });

  test("the other listed models stay behind as fallback", async () => {
    const calls: string[] = [], checks: string[] = [];
    const res = await router(downgrade, calls, checks, { failing: ["mid@claude"] }).query(req(), "chatting");
    expect(res.message.content).toBe("ok");
    expect(calls).toEqual(["mid@claude", "big@claude"]);
  });

  test("without a fallback chain the mode's own refs are used, not other modes", async () => {
    const calls: string[] = [], checks: string[] = [];
    await router(downgrade, calls, checks, { chain: false }).query(req(), "chatting");
    expect(calls).toEqual(["mid@claude"]);
  });

  test("downgrade with no listed model in the route is refused", async () => {
    const calls: string[] = [], checks: string[] = [];
    const err = await router({ ...downgrade, downgradeTo: ["small@minimax"] }, calls, checks).query(req(), "chatting").catch((e) => e);
    expect((err as ProviderError).code).toBe("QUOTA_EXHAUSTED");
    expect(calls).toEqual([]);
  });

  test("within budget the usual route is kept", async () => {
    const calls: string[] = [], checks: string[] = [];
    await router({ state: "warn" }, calls, checks).query(req(), "chatting");
    expect(calls).toEqual(["big@claude"]);
  });

  test("a request with no agent is not checked", async () => {
    const calls: string[] = [], checks: string[] = [];
    await router({ state: "exceeded", action: "request" }, calls, checks).query({ ...req(), agent: "" }, "chatting");
    expect(checks).toEqual([]);
    expect(calls).toEqual(["big@claude"]);
  });

  test("cost order treats free and plan models as zero and keeps ties in their original order", () => {
    const prices: Record<string, ModelPrice> = { a: { input: 1, output: 1 }, b: { input: 9, output: 9, plan: true }, c: { input: 0, output: 0, free: true }, d: { input: 5, output: 5 } };
    const list = ["d", "a", "b", "c"].map((model) => ({ provider: "p", model }));
    expect(orderByCost(list, (_p, m) => prices[m]!).map((c) => c.model)).toEqual(["b", "c", "a", "d"]);
    expect(cheapestCandidate(list, (_p, m) => prices[m]!)?.model).toBe("b");
  });
});

describe("shared meeting/encounter providers", () => {
  test("they carry the budget guard, and a downgrade stays inside the shared-safe route", async () => {
    // small@minimax is listed, cheaper and in the agent's mode map, but not in its shared-safe route.
    const providersDir = tmp("anima-budget-providers-");
    const previousBreaker = process.env.ANIMA_BREAKER_FILE;
    process.env.ANIMA_BREAKER_FILE = join(providersDir, "breaker.json");
    const def = (id: string, models: string[], sharedSafe: boolean) =>
      `id: ${id}\nlabel: ${id}\nbaseUrl: https://mock.local/v1\napi: openai-completions\napiKey: mock-key\nsharedSafe: ${sharedSafe}\nmodels:\n${models.map((m) => `  - id: ${m}`).join("\n")}\n`;
    writeFileSync(join(providersDir, "claude.yaml"), def("claude", ["big", "mid"], true));
    writeFileSync(join(providersDir, "minimax.yaml"), def("minimax", ["small"], false));

    const calls: string[] = [], checks: string[] = [];
    const agent = {
      name: "bruno",
      provider: {
        type: "claude",
        model: "big",
        retry: 1,
        fallback: [{ type: "claude", model: "mid", retry: 1 }],
        modeMap: { chatting: ["small@minimax"] },
      },
    } as unknown as AgentConfig;
    const providers = createSharedAutonomousProviders([agent], {
      providersDir,
      priceOf,
      createProvider: recordingFactory(calls),
      budget: { check: async (agentId) => { checks.push(agentId); return { agentId, state: "exceeded", action: "downgrade", downgradeTo: ["mid@claude", "big@claude", "small@minimax"], spentUsd: 6, dailyUsd: 5 }; } },
    });
    const provider = await providers.get("bruno")!;
    expect(provider?.sharedSafe).toBe(true);
    await provider!.query({ messages: [{ role: "user", content: "hi" }], agent: "bruno" } as ProviderRequest);
    expect(checks).toEqual(["bruno"]);
    expect(calls).toEqual(["mid@claude"]);
    if (previousBreaker === undefined) delete process.env.ANIMA_BREAKER_FILE;
    else process.env.ANIMA_BREAKER_FILE = previousBreaker;
  });
});

// --- Pause of autonomous ticks ---

describe("TickRunner budget pause", () => {
  const config: AgentConfig = { name: "bruno", reflectionEnabled: true };

  async function runTick(paused: boolean): Promise<{ oriented: boolean; asked: string[] }> {
    const rooms = tmp("anima-budget-ticks-");
    mkdirSync(join(rooms, "_shared"), { recursive: true });
    const asked: string[] = [];
    const runner = new TickRunner("bruno", config, {} as never, rooms, new ObservationStore(rooms), {
      budget: { isPaused: (agent) => { asked.push(agent); return paused; } },
      now: () => 10_000,
    });
    let oriented = false;
    (runner as unknown as { orient: () => Promise<never> }).orient = async () => {
      oriented = true;
      throw new Error("stop after orient");
    };
    const errors = console.error;
    console.error = () => {};
    try {
      await (runner as unknown as { tick(source: "time" | "knock"): Promise<void> }).tick("time");
    } finally {
      console.error = errors;
    }
    return { oriented, asked };
  }

  test("with pause at the cap, an autonomous tick is skipped before it reads or calls anything", async () => {
    expect(await runTick(true)).toEqual({ oriented: false, asked: ["bruno"] });
  });

  test("within budget the tick runs as before", async () => {
    expect(await runTick(false)).toEqual({ oriented: true, asked: ["bruno"] });
  });
});
