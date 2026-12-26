import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProactiveLedger, type ShadowFacts } from "../../src/continuity/proactive-ledger";
import { parseProactiveTriggerConfig, type ProactiveTriggerConfig } from "../../src/continuity/proactive-trigger-config";
import { createOwnerActivityRecorder, ProactiveIdleTrigger } from "../../src/continuity/proactive-trigger";
import { runPreparation, type ContextSources, type PreparationAgentRunner } from "../../src/continuity/proactive-runner";
import {
  ProactiveShadowDelivery,
  readShadowResults,
  type ShadowFactsSource,
} from "../../src/continuity/proactive-shadow";
import { admitShadow, revalidationHolds, shadowOutcome } from "../../src/continuity/proactive-shadow-rules";

const HOUR = 3_600_000;
const SCOPE = { agentId: "eli", channel: "telegram:42" };
const TRIGGER_SCOPE = { ...SCOPE, triggerKind: "idle-lookback" };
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
  shadowDelivery: true,
};
// 10:00 in Toronto, inside the allowed hours.
const T0 = Date.UTC(2026, 5, 10, 14, 0);
const OK_FACTS: ShadowFacts = { authorized: true, proactiveAllowed: true, preferenceVersion: 1, sourceVersion: 2, handling: "open" };

let dir: string;
let ledger: ProactiveLedger;
let clock: { t: number; now(): number };
let facts: ShadowFactsSource & { calls: number; next: () => ShadowFacts; onRead?: (call: number) => void };

function config(): ProactiveTriggerConfig {
  const res = parseProactiveTriggerConfig(RAW_CONFIG);
  if (!res.ok || !res.enabled) throw new Error("config should parse");
  return res.config;
}

function makeFacts(): typeof facts {
  const source = {
    calls: 0,
    next: () => OK_FACTS,
    onRead: undefined as ((call: number) => void) | undefined,
    async read() {
      source.calls += 1;
      source.onRead?.(source.calls);
      return source.next();
    },
  };
  return source;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-proactive-shadow-"));
  ledger = new ProactiveLedger(join(dir, "proactive.db"));
  clock = { t: T0, now() { return this.t; } };
  facts = makeFacts();
});

afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

const SOURCES: ContextSources = {
  recent_conversation: { read: async () => [{ text: "owner asked about the dentist", at: T0 - HOUR, agentId: "eli" }] },
};

function candidateRunner(): PreparationAgentRunner {
  return {
    run: async () => ({
      kind: "output",
      text: JSON.stringify({ result: "candidate", summary: "Book the dentist", whyNow: "Open for two days" }),
      usage: { calls: 1, tokens: 400 },
    }),
  };
}

/** Slices 1 to 3: an owner event, the idle trigger, and a preparation run that ends with a candidate. */
async function prepared(runner: PreparationAgentRunner = candidateRunner()): Promise<string> {
  ledger.recordOwnerActivity(SCOPE, T0 - 3 * HOUR);
  const trigger = new ProactiveIdleTrigger({ ledger, config: RAW_CONFIG, clock });
  const res = trigger.tick();
  if (!res.admitted) throw new Error(`expected admission, got ${res.reason}`);
  const key = res.candidate.occurrenceKey;
  const run = await runPreparation({ ledger, runner, sources: SOURCES, scope: TRIGGER_SCOPE, clock }, key);
  if (!run.ran || run.outcome !== "would_deliver") throw new Error(`expected a candidate, got ${JSON.stringify(run)}`);
  return key;
}

function shadow(overrides: Partial<ConstructorParameters<typeof ProactiveShadowDelivery>[0]> = {}): ProactiveShadowDelivery {
  return new ProactiveShadowDelivery({ ledger, config: RAW_CONFIG, facts, clock, ...overrides });
}

describe("shadow delivery", () => {
  test("end to end across the four slices: owner event, trigger, preparation, shadow record", async () => {
    const key = await prepared();
    const report = await shadow().process(key);
    expect(report.ran).toBe(true);
    if (!report.ran) return;
    expect(report.record.result).toBe("would_deliver");
    expect(facts.calls).toBe(2);
    const read = readShadowResults(ledger, { id: "op" }, () => true);
    expect(read).toEqual({ ok: true, aggregates: { total: 1, counts: { would_deliver: 1, held: 0, suppressed: 0, silent: 0 }, tokenCost: 400 } });
  });

  test("proof of no send: the candidate stays a shadow record and no delivery claim or dispatch exists", async () => {
    const key = await prepared();
    await shadow().process(key);
    const candidate = ledger.get(key)!;
    expect(candidate.state).toBe("would_deliver");
    expect(candidate.deliveryGeneration).toBe(0);
    expect(ledger.claimHistory(key, "delivery")).toEqual([]);
    expect(ledger.claim(key, "delivery", { now: T0, leaseMs: 1000 })).toEqual({ ok: false, reason: "terminal" });
    expect(ledger.markDispatched(key, 1, T0)).toEqual({ ok: false, reason: "terminal" });
    expect(ledger.settleDelivery(key, 1, "delivered", T0)).toEqual({ ok: false, reason: "terminal" });
    const source = readFileSync(join(import.meta.dir, "..", "..", "src", "continuity", "proactive-shadow.ts"), "utf8");
    expect(source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")).not.toMatch(/telegram|sendMessage|markDispatched|settleDelivery|fetch\(/i);
  });

  test("a shadow outcome is never sent, including after a mode change", async () => {
    const key = await prepared();
    await shadow().process(key);
    const off = shadow({ config: { ...RAW_CONFIG, shadowDelivery: false } });
    expect(off.enabled).toBe(false);
    expect(await off.process(key)).toEqual({ ran: false, reason: "disabled" });
    expect(ledger.get(key)!.state).toBe("would_deliver");
    expect(ledger.get(key)!.outcome).toBe("would_deliver");
    expect(ledger.shadowRecord(key)!.result).toBe("would_deliver");
    expect(ledger.claimHistory(key, "delivery")).toEqual([]);
  });

  test("disabled by default: no shadow flag and no config both do nothing", async () => {
    const key = await prepared();
    const { shadowDelivery: _unused, ...withoutFlag } = RAW_CONFIG;
    expect(await shadow({ config: withoutFlag }).process(key)).toEqual({ ran: false, reason: "disabled" });
    expect(await shadow({ config: undefined }).process(key)).toEqual({ ran: false, reason: "disabled" });
    expect(ledger.shadowRecord(key)).toBeNull();
    expect(facts.calls).toBe(0);
  });

  test("new owner activity during the recheck suppresses the record", async () => {
    const key = await prepared();
    const recorder = createOwnerActivityRecorder({ ledger, config: RAW_CONFIG, clock });
    facts.onRead = (call) => { if (call === 2) recorder({ chatId: "42", senderId: "owner", kind: "message" }); };
    const report = await shadow().process(key);
    expect(report.ran && report.record).toMatchObject({ result: "suppressed", detail: "stale_generation" });
  });

  test("owner activity before the handoff suppresses the record", async () => {
    const key = await prepared();
    ledger.recordOwnerActivity(SCOPE, T0);
    const report = await shadow().process(key);
    expect(report.ran && report.record).toMatchObject({ result: "suppressed", detail: "stale_generation" });
    expect(facts.calls).toBe(1);
  });

  test("unknown history is held", async () => {
    const key = await prepared();
    ledger.close();
    ledger = new ProactiveLedger(join(dir, "proactive.db"));
    // The owner history row is gone: the occurrence still exists, but nothing proves the owner is idle.
    const other = new ProactiveLedger(join(dir, "proactive.db"));
    (other as unknown as { db: { run(sql: string): void } }).db.run("DELETE FROM proactive_owner_activity");
    other.close();
    const report = await shadow().process(key);
    expect(report.ran && report.record).toMatchObject({ result: "held", detail: "history_unknown" });
  });

  test("outside the allowed hours is held and stays held", async () => {
    const key = await prepared();
    clock.t = Date.UTC(2026, 5, 10, 3, 0); // 23:00 in Toronto
    const report = await shadow().process(key);
    expect(report.ran && report.record).toMatchObject({ result: "held", detail: "outside_hours" });
    clock.t = T0;
    expect(await shadow().process(key)).toEqual({ ran: false, reason: "already-recorded" });
    expect(ledger.shadowRecord(key)!.result).toBe("held");
  });

  test("hours that end during the recheck are held at the fence", async () => {
    const key = await prepared();
    facts.onRead = (call) => { if (call === 2) clock.t = Date.UTC(2026, 5, 11, 1, 30); };
    const report = await shadow({ leaseMs: 48 * HOUR }).process(key);
    expect(report.ran && report.record).toMatchObject({ result: "held", detail: "outside_hours" });
  });

  test("already handled or declined is suppressed", async () => {
    for (const handling of ["handled", "declined"] as const) {
      const sub = mkdtempSync(join(tmpdir(), "anima-proactive-shadow-"));
      ledger.close();
      ledger = new ProactiveLedger(join(sub, "p.db"));
      const key = await prepared();
      facts.next = () => ({ ...OK_FACTS, handling });
      const report = await shadow().process(key);
      expect(report.ran && report.record).toMatchObject({ result: "suppressed", detail: handling });
      rmSync(sub, { recursive: true, force: true });
    }
  });

  test("unknown handling history is held", async () => {
    const key = await prepared();
    facts.next = () => ({ ...OK_FACTS, handling: "unknown" });
    const report = await shadow().process(key);
    expect(report.ran && report.record).toMatchObject({ result: "held", detail: "facts_unknown" });
  });

  test("a preference that turns proactive work off is suppressed", async () => {
    const key = await prepared();
    facts.next = () => ({ ...OK_FACTS, proactiveAllowed: false, preferenceVersion: 2 });
    const report = await shadow().process(key);
    expect(report.ran && report.record).toMatchObject({ result: "suppressed", detail: "preference_off" });
  });

  test("a preference updated during the recheck is suppressed", async () => {
    const key = await prepared();
    facts.next = () => (facts.calls >= 2 ? { ...OK_FACTS, preferenceVersion: 2 } : OK_FACTS);
    const report = await shadow().process(key);
    expect(report.ran && report.record).toMatchObject({ result: "suppressed", detail: "preference_changed" });
  });

  test("a stale or missing source is held", async () => {
    const key = await prepared();
    facts.next = () => ({ ...OK_FACTS, sourceVersion: 5 });
    expect((await shadow().process(key) as { record: { detail: string } }).record.detail).toBe("source_stale");
    const second = await prepared2();
    facts.next = () => ({ ...OK_FACTS, sourceVersion: null });
    expect((await shadow().process(second) as { record: { detail: string; result: string } }).record).toMatchObject({ result: "held", detail: "source_missing" });
  });

  test("a source that goes stale during the recheck is held at the fence", async () => {
    const key = await prepared();
    facts.next = () => (facts.calls >= 2 ? { ...OK_FACTS, sourceVersion: 3 } : OK_FACTS);
    const report = await shadow().process(key);
    expect(report.ran && report.record).toMatchObject({ result: "held", detail: "source_stale" });
  });

  test("a candidate with nothing to say is silent", async () => {
    const key = await prepared();
    (ledger as unknown as { db: { run(sql: string, p: unknown[]): void } }).db.run("UPDATE proactive_candidates SET prepared_summary = '' WHERE occurrence_key = ?", [key]);
    const report = await shadow().process(key);
    expect(report.ran && report.record).toMatchObject({ result: "silent", detail: "no_content" });
  });

  test("not authorized records nothing", async () => {
    const key = await prepared();
    facts.next = () => ({ ...OK_FACTS, authorized: false });
    expect(await shadow().process(key)).toEqual({ ran: false, reason: "unauthorized" });
    expect(ledger.shadowRecord(key)).toBeNull();
    expect(ledger.shadowClaim(key, T0)).toBeNull();
  });

  test("a candidate that is not prepared, or belongs to another scope, records nothing", async () => {
    ledger.recordOwnerActivity(SCOPE, T0 - 3 * HOUR);
    const res = new ProactiveIdleTrigger({ ledger, config: RAW_CONFIG, clock }).tick();
    if (!res.admitted) throw new Error("admit");
    expect(await shadow().process(res.candidate.occurrenceKey)).toEqual({ ran: false, reason: "not-prepared" });
    expect(await shadow().process("missing")).toEqual({ ran: false, reason: "not-found" });
    const key = await prepared2();
    expect(await shadow({ config: { ...RAW_CONFIG, channel: "telegram:99" } }).process(key)).toEqual({ ran: false, reason: "scope-mismatch" });
  });

  test("silent, failed and cancelled preparations are not rechecked", async () => {
    ledger.recordOwnerActivity(SCOPE, T0 - 3 * HOUR);
    const res = new ProactiveIdleTrigger({ ledger, config: RAW_CONFIG, clock }).tick();
    if (!res.admitted) throw new Error("admit");
    const silent = await runPreparation({
      ledger, sources: SOURCES, scope: TRIGGER_SCOPE, clock,
      runner: { run: async () => ({ kind: "output", text: '{"result":"silent"}', usage: { calls: 1, tokens: 10 } }) },
    }, res.candidate.occurrenceKey);
    expect(silent.ran && silent.outcome).toBe("silent");
    expect(await shadow().process(res.candidate.occurrenceKey)).toEqual({ ran: false, reason: "not-prepared" });
  });

  test("already recorded: a second process call does not record again", async () => {
    const key = await prepared();
    await shadow().process(key);
    expect(await shadow().process(key)).toEqual({ ran: false, reason: "already-recorded" });
    expect(ledger.shadowAggregates().total).toBe(1);
  });

  test("duplicate simultaneous shadow claims: one wins, one record", async () => {
    const key = await prepared();
    const a = shadow();
    const b = shadow();
    const [one, two] = await Promise.all([a.process(key), b.process(key)]);
    const results = [one, two];
    expect(results.filter((r) => r.ran).length).toBe(1);
    const loser = results.find((r) => !r.ran)!;
    expect(["already-claimed", "already-recorded"]).toContain((loser as { reason: string }).reason);
    expect(ledger.shadowAggregates().total).toBe(1);
  });

  test("two connections to one store claim once", async () => {
    const key = await prepared();
    const second = new ProactiveLedger(join(dir, "proactive.db"));
    const policy = { enabled: true, ...SCOPE, allowedHours: config().allowedHours, timezone: config().timezone };
    const first = ledger.claimShadow(key, policy, OK_FACTS, { now: T0, leaseMs: 1000 });
    const lost = second.claimShadow(key, policy, OK_FACTS, { now: T0, leaseMs: 1000 });
    second.close();
    expect(first).toMatchObject({ ok: true, kind: "claimed" });
    expect(lost).toEqual({ ok: false, reason: "already-claimed" });
  });

  test("cancellation during the recheck is suppressed", async () => {
    const key = await prepared();
    const controller = new AbortController();
    facts.onRead = (call) => { if (call === 2) controller.abort(); };
    const report = await shadow({ signal: controller.signal }).process(key);
    expect(report.ran && report.record).toMatchObject({ result: "suppressed", detail: "cancelled" });
  });

  test("restart: an in-lease claim blocks, an expired claim is reclaimed and the stale holder is fenced out", async () => {
    const key = await prepared();
    const policy = { enabled: true, ...SCOPE, allowedHours: config().allowedHours, timezone: config().timezone };
    const first = ledger.claimShadow(key, policy, OK_FACTS, { now: T0, leaseMs: 1000 });
    if (!first.ok || first.kind !== "claimed") throw new Error("claim");
    ledger.close();
    ledger = new ProactiveLedger(join(dir, "proactive.db"));
    expect(ledger.claimShadow(key, policy, OK_FACTS, { now: T0 + 500, leaseMs: 1000 })).toEqual({ ok: false, reason: "already-claimed" });
    const second = ledger.claimShadow(key, policy, OK_FACTS, { now: T0 + 2000, leaseMs: 1000 });
    if (!second.ok || second.kind !== "claimed") throw new Error("reclaim");
    expect(second.claim.generation).toBe(2);
    expect(ledger.recordShadow(key, first.claim.generation, policy, OK_FACTS, { now: T0 + 2100 })).toEqual({ ok: false, reason: "stale-claim" });
    const done = ledger.recordShadow(key, 2, policy, OK_FACTS, { now: T0 + 2100 });
    expect(done).toMatchObject({ ok: true, record: { result: "would_deliver" } });
    ledger.close();
    ledger = new ProactiveLedger(join(dir, "proactive.db"));
    expect(ledger.shadowRecord(key)!.result).toBe("would_deliver");
    expect(ledger.claimShadow(key, policy, OK_FACTS, { now: T0 + 9000, leaseMs: 1000 })).toEqual({ ok: false, reason: "already-recorded" });
  });

  test("an expired lease cannot record", async () => {
    const key = await prepared();
    const policy = { enabled: true, ...SCOPE, allowedHours: config().allowedHours, timezone: config().timezone };
    const first = ledger.claimShadow(key, policy, OK_FACTS, { now: T0, leaseMs: 1000 });
    if (!first.ok || first.kind !== "claimed") throw new Error("claim");
    expect(ledger.recordShadow(key, first.claim.generation, policy, OK_FACTS, { now: T0 + 1000 })).toEqual({ ok: false, reason: "stale-claim" });
    expect(ledger.shadowRecord(key)).toBeNull();
  });

  test("a facts source that fails records nothing", async () => {
    const key = await prepared();
    const broken: ShadowFactsSource = { read: async () => { throw new Error("down"); } };
    expect(await shadow({ facts: broken }).process(key)).toEqual({ ran: false, reason: "facts-unavailable" });
    expect(ledger.shadowRecord(key)).toBeNull();
  });
});

describe("operator read boundary", () => {
  test("an unauthorized or missing principal reads nothing", async () => {
    const key = await prepared();
    await shadow().process(key);
    expect(readShadowResults(ledger, { id: "intruder" }, () => false)).toEqual({ ok: false, reason: "unauthorized" });
    expect(readShadowResults(ledger, null, () => true)).toEqual({ ok: false, reason: "unauthorized" });
    expect(readShadowResults(ledger, { id: "op" }, () => { throw new Error("boom"); })).toEqual({ ok: false, reason: "unauthorized" });
  });

  test("aggregates by default, keys and reason codes only on request, never candidate text", async () => {
    const key = await prepared();
    await shadow().process(key);
    const aggregate = readShadowResults(ledger, { id: "op" }, () => true);
    expect(aggregate.ok && aggregate.records).toBeUndefined();
    const detailed = readShadowResults(ledger, { id: "op" }, () => true, { detail: true });
    expect(detailed.ok && detailed.records).toHaveLength(1);
    expect(JSON.stringify(detailed)).not.toContain("dentist");
  });

  test("retention drops shadow rows with their occurrence", async () => {
    const key = await prepared();
    await shadow().process(key);
    const small = new ProactiveLedger(join(dir, "proactive.db"), { retentionMs: 1000 });
    expect(small.prune(T0 + 10_000)).toBe(1);
    expect(small.shadowRecord(key)).toBeNull();
    small.close();
  });
});

/** A second prepared occurrence in the same store, one day later. */
async function prepared2(): Promise<string> {
  clock.t = T0 + 24 * HOUR;
  ledger.recordOwnerActivity(SCOPE, clock.t - 3 * HOUR);
  const res = new ProactiveIdleTrigger({ ledger, config: RAW_CONFIG, clock }).tick();
  if (!res.admitted) throw new Error(`expected admission, got ${res.reason}`);
  const run = await runPreparation({ ledger, runner: candidateRunner(), sources: SOURCES, scope: TRIGGER_SCOPE, clock }, res.candidate.occurrenceKey);
  if (!run.ran || run.outcome !== "would_deliver") throw new Error("prepare");
  return res.candidate.occurrenceKey;
}

describe("shadow rules and laws (gdp-wired)", () => {
  test("rule spot checks", () => {
    expect(revalidationHolds(1, 1, 1, 1, 1, 1)).toBe(1);
    for (let i = 0; i < 6; i += 1) {
      const flags = [1, 1, 1, 1, 1, 1];
      flags[i] = 0;
      expect(revalidationHolds(...(flags as [number, number, number, number, number, number]))).toBe(0);
    }
    expect(admitShadow(1, 1, 1, 1, 1, 1, 1)).toBe(1);
    for (let i = 0; i < 7; i += 1) {
      const flags = [1, 1, 1, 1, 1, 1, 1];
      flags[i] = 0;
      expect(admitShadow(...(flags as [number, number, number, number, number, number, number]))).toBe(0);
    }
    expect(shadowOutcome(1, 1, 1, 1, 1, 1, 1, 1, 1)).toBe(7);
    expect(shadowOutcome(0, 1, 1, 1, 1, 1, 1, 1, 1)).toBe(1);
    expect(shadowOutcome(1, 0, 1, 1, 1, 1, 1, 1, 1)).toBe(2);
    expect(shadowOutcome(1, 1, 1, 1, 1, 1, 0, 1, 1)).toBe(1);
    expect(shadowOutcome(1, 1, 1, 1, 1, 1, 1, 1, 0)).toBe(3);
  });

  const bin = join("node_modules", ".bin", "gdp-wired");
  const root = join(import.meta.dir, "..", "..");
  const check = (file: string) => {
    const run = Bun.spawnSync([bin, "check", "--no-propose", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };
  const installed = existsSync(join(root, bin));

  test.skipIf(!installed)("the real shadow rules prove all 29 stated laws", () => {
    const res = check("src/continuity/proactive-shadow-rules.ts");
    expect(res.out).toContain("29 of 29 stated laws proven");
    expect(res.code).toBe(0);
  }, 120_000);

  test.skipIf(!installed)("negative control: an admission that ignores hours, a revalidation that ignores a stale source and unknown history delivered are refused", () => {
    const res = check("test/fixtures/gdp/proactive-shadow-broken.ts");
    expect(res.out).toContain("3 broken");
  }, 120_000);
});
