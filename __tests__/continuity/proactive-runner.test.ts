import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProactiveLedger } from "../../src/continuity/proactive-ledger";
import { parseProactiveTriggerConfig, type ProactiveTriggerConfig } from "../../src/continuity/proactive-trigger-config";
import {
  buildPreparationPrompt,
  runPreparation,
  type ContextItem,
  type ContextSources,
  type PreparationAgentRunner,
  type PreparationDeps,
  type RunnerInput,
  type RunnerResult,
} from "../../src/continuity/proactive-runner";
import { admitRun, completionKind, settlementState, withinLimits } from "../../src/continuity/proactive-runner-rules";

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
};
const T0 = Date.UTC(2026, 5, 10, 14, 0);

let dir: string;
let ledger: ProactiveLedger;
let clock: { t: number; now(): number };

function config(): ProactiveTriggerConfig {
  const res = parseProactiveTriggerConfig(RAW_CONFIG);
  if (!res.ok || !res.enabled) throw new Error("config should parse");
  return res.config;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-proactive-runner-"));
  ledger = new ProactiveLedger(join(dir, "proactive.db"));
  clock = { t: T0, now() { return this.t; } };
});

afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One admitted occurrence with its budget reservation, as the idle trigger leaves it. */
function admitOne(): string {
  ledger.recordOwnerActivity(SCOPE, T0 - 3 * HOUR);
  const activity = ledger.ownerActivity(SCOPE.agentId, SCOPE.channel)!;
  const res = ledger.admitIdle(config(), { ...SCOPE, observedGeneration: activity.generation, now: T0 });
  if (!res.admitted) throw new Error(`expected admission, got ${res.reason}`);
  return res.candidate.occurrenceKey;
}

const item = (text: string, agentId = "eli", at = T0 - HOUR): ContextItem => ({ text, at, agentId });
const source = (items: ContextItem[]) => ({ read: async () => items });
const SOURCES: ContextSources = {
  identity: source([item("I am Eli.")]),
  recent_conversation: source([item("owner asked about the dentist")]),
  corrected_preferences: source([item("owner prefers short notes")]),
  open_work: source([item("book dentist appointment")]),
};

function fakeRunner(handler: (input: RunnerInput) => Promise<RunnerResult> | RunnerResult): PreparationAgentRunner & { calls: RunnerInput[] } {
  const calls: RunnerInput[] = [];
  return { calls, run: async (input) => { calls.push(input); return handler(input); } };
}

function deps(runner: PreparationAgentRunner, overrides: Partial<PreparationDeps> = {}): PreparationDeps {
  return { ledger, runner, sources: SOURCES, scope: TRIGGER_SCOPE, clock, ...overrides };
}

const out = (text: string, tokens = 400): RunnerResult => ({ kind: "output", text, usage: { calls: 1, tokens } });

describe("preparation run outcomes", () => {
  test("silence is a normal result and keeps its own state", async () => {
    const key = admitOne();
    const report = await runPreparation(deps(fakeRunner(() => out('{"result":"silent"}'))), key);
    expect(report).toMatchObject({ ran: true, outcome: "silent" });
    const row = ledger.get(key)!;
    expect(row.state).toBe("silent");
    expect(row.outcomeDetail).toBe("silent");
    expect(row.preparedSummary).toBe("");
    expect(ledger.reservation(key)).toMatchObject({ status: "settled", spent: { calls: 1, tokens: 400 } });
  });

  test("a candidate is written as a revision and ends as the shadow would-deliver outcome", async () => {
    const key = admitOne();
    const reply = '{"result":"candidate","summary":"Dentist booking is still open","whyNow":"asked twice this week","decisionNeeded":"Pick a day"}';
    const report = await runPreparation(deps(fakeRunner(() => { clock.t += 5000; return out(reply, 700); })), key);
    expect(report).toMatchObject({ ran: true, outcome: "would_deliver" });
    const row = ledger.get(key)!;
    expect(row).toMatchObject({
      state: "would_deliver",
      preparedSummary: "Dentist booking is still open",
      whyNow: "asked twice this week",
      decisionNeeded: "Pick a day",
      candidateRevision: 2,
      sourceVersion: 2,
    });
    expect(ledger.reservation(key)).toMatchObject({ status: "settled", spent: { calls: 1, tokens: 700, timeMs: 5000 } });
    expect(ledger.claim(key, "delivery", { now: clock.t, leaseMs: 1000 })).toEqual({ ok: false, reason: "terminal" });
  });

  test("a refusal is kept apart from silence", async () => {
    const key = admitOne();
    const report = await runPreparation(deps(fakeRunner(() => ({ kind: "refusal", usage: { calls: 1, tokens: 50 } }))), key);
    expect(report).toMatchObject({ outcome: "refused", detail: "refusal" });
    expect(ledger.get(key)!.state).toBe("refused");
  });

  test("a provider error and a parse failure are both failed but keep different details, with no retry", async () => {
    const a = admitOne();
    const thrown = fakeRunner(() => { throw new Error("provider down"); });
    const first = await runPreparation(deps(thrown), a);
    expect(first).toMatchObject({ outcome: "failed", detail: "provider_error" });
    // Usage is unknown after a throw, so the whole reservation counts as spent.
    expect(ledger.reservation(a)).toMatchObject({ status: "settled", spent: { tokens: 1000 } });
    expect(await runPreparation(deps(thrown), a)).toMatchObject({ ran: false, reason: "terminal" });
    expect(thrown.calls).toHaveLength(1);

    ledger.close();
    ledger = new ProactiveLedger(join(dir, "second.db"));
    const b = admitOne();
    const second = await runPreparation(deps(fakeRunner(() => out("here is some prose"))), b);
    expect(second).toMatchObject({ outcome: "failed", detail: "parse_failure" });
    for (const bad of ['{"result":"maybe"}', '{"result":"candidate","summary":"","whyNow":"x"}', "[]", "null"]) {
      ledger.close();
      ledger = new ProactiveLedger(join(dir, `p-${bad.length}-${bad.charCodeAt(2)}.db`));
      expect(await runPreparation(deps(fakeRunner(() => out(bad))), admitOne())).toMatchObject({ outcome: "failed", detail: "parse_failure" });
    }
  });

  test("a candidate carrying a credential-shaped value is a parse failure, not stored", async () => {
    const key = admitOne();
    const reply = '{"result":"candidate","summary":"use token: abcd1234efgh","whyNow":"now"}';
    expect(await runPreparation(deps(fakeRunner(() => out(reply))), key)).toMatchObject({ outcome: "failed", detail: "unsafe_text" });
    expect(ledger.get(key)!.preparedSummary).toBe("");
  });

  test("an unavailable source fails the run before the runner starts, and nothing is filled in", async () => {
    const key = admitOne();
    const runner = fakeRunner(() => out('{"result":"silent"}'));
    const sources: ContextSources = { ...SOURCES, recent_conversation: { read: async () => { throw new Error("store offline"); } } };
    const report = await runPreparation(deps(runner, { sources }), key);
    expect(report).toMatchObject({ ran: false, outcome: "failed", detail: "source_unavailable:recent_conversation" });
    expect(runner.calls).toHaveLength(0);
    expect(ledger.reservation(key)).toMatchObject({ status: "settled", spent: { calls: 0, tokens: 0, timeMs: 0 } });
  });

  test("truncated and missing context is visible in the prompt, the report and the ledger", async () => {
    const key = admitOne();
    const runner = fakeRunner(() => out('{"result":"silent"}'));
    const sources: ContextSources = {
      identity: source([item("I am Eli.")]),
      recent_conversation: source([item("a".repeat(60), "eli", T0 - 2 * HOUR), item("b".repeat(60), "eli", T0 - HOUR)]),
    };
    const report = await runPreparation(deps(runner, { sources, maxContextBytes: 80 }), key);
    expect(report).toMatchObject({ contextTruncated: true, missingContext: ["corrected_preferences", "open_work"] });
    expect(runner.calls[0]!.context).toMatchObject({ truncated: true, droppedItems: 1, bytes: 69 });
    expect(runner.calls[0]!.prompt).toContain("left out to fit the size cap");
    expect(runner.calls[0]!.prompt).toContain("no context was available from: corrected_preferences, open_work");
    expect(ledger.get(key)!.outcomeDetail).toBe("silent+context_truncated+context_missing");
  });

  test("every context item carries its source and timestamp in the prompt", async () => {
    const key = admitOne();
    const runner = fakeRunner(() => out('{"result":"silent"}'));
    await runPreparation(deps(runner), key);
    expect(runner.calls[0]!.prompt).toContain(`[identity @ ${new Date(T0 - HOUR).toISOString()}] I am Eli.`);
  });

  test("the prompt treats silence as normal and is not the Castle turn prompt", () => {
    const prompt = buildPreparationPrompt({ entries: [], bytes: 0, truncated: false, droppedItems: 0, missing: [] });
    expect(prompt).toContain("Doing nothing is a normal and expected result");
    expect(prompt).toContain('{"result":"silent"}');
    expect(prompt).toContain("cannot send a message");
  });

  test("budget exhausted: usage past the reservation stops the run and is charged only the reservation", async () => {
    const key = admitOne();
    const runner = fakeRunner(async (input) => {
      input.reportUsage({ calls: 1, tokens: 5000 });
      await new Promise((resolve) => input.signal.addEventListener("abort", resolve));
      return out('{"result":"silent"}');
    });
    const report = await runPreparation(deps(runner), key);
    expect(report).toMatchObject({ outcome: "budget_blocked", detail: "limit_exceeded" });
    expect(ledger.reservation(key)).toMatchObject({ status: "settled", spent: { tokens: 1000 } });
  });

  test("budget exhausted: no reservation means no run", async () => {
    admitOne();
    const created = ledger.createOrGet({
      ...TRIGGER_SCOPE, occurrenceKey: "bare", ownerGeneration: 1, candidateRevision: 1, sourceVersion: 1,
      preparedSummary: "", whyNow: "test", origin: { kind: "job", ref: "bare" }, now: T0,
    });
    expect(created.ok).toBe(true);
    const runner = fakeRunner(() => out('{"result":"silent"}'));
    const report = await runPreparation(deps(runner), "bare");
    expect(report).toMatchObject({ ran: false, outcome: "budget_blocked", detail: "no_reservation" });
    expect(runner.calls).toHaveLength(0);
  });

  test("cancellation during preparation settles cancelled with the usage so far", async () => {
    const key = admitOne();
    const controller = new AbortController();
    const runner = fakeRunner(async (input) => {
      input.reportUsage({ calls: 1, tokens: 120 });
      controller.abort();
      await new Promise(() => {}); // a runner that ignores the signal is still stopped
      return out('{"result":"silent"}');
    });
    const report = await runPreparation(deps(runner, { signal: controller.signal }), key);
    expect(report).toMatchObject({ outcome: "cancelled", detail: "cancelled" });
    expect(ledger.reservation(key)).toMatchObject({ status: "settled", spent: { calls: 1, tokens: 120 } });
    expect(ledger.activeClaim(key, "preparation")).toBeNull();
  });

  test("a run past its time limit is stopped and fails", async () => {
    const key = admitOne();
    const runner = fakeRunner(() => new Promise<RunnerResult>(() => {}));
    let fire: (() => void) | null = null;
    const report = await Promise.race([
      runPreparation(deps(runner, { setTimeoutFn: (cb) => { fire = cb; return 1; }, clearTimeoutFn: () => {} }), key),
      (async () => { while (!fire) await new Promise((r) => setTimeout(r, 1)); (fire as () => void)(); return new Promise<never>(() => {}); })(),
    ]);
    expect(report).toMatchObject({ outcome: "failed", detail: "time_limit" });
  });
});

describe("scope, generation and isolation", () => {
  test("a stale owner generation before the run cancels it without running", async () => {
    const key = admitOne();
    ledger.recordOwnerActivity(SCOPE, T0 + 1);
    const runner = fakeRunner(() => out('{"result":"silent"}'));
    const report = await runPreparation(deps(runner), key);
    expect(runner.calls).toHaveLength(0);
    expect(report.ran).toBe(false);
    expect(ledger.get(key)!.state).toBe("cancelled");
    expect(ledger.reservation(key)).toMatchObject({ status: "settled" });
  });

  test("a stale generation at completion discards the candidate and settles the budget", async () => {
    const key = admitOne();
    const runner = fakeRunner(async () => {
      ledger.recordOwnerActivity(SCOPE, T0 + 10); // the owner wrote while the run prepared
      return out('{"result":"candidate","summary":"too late","whyNow":"x"}', 300);
    });
    const report = await runPreparation(deps(runner), key);
    expect(report).toMatchObject({ outcome: "cancelled" });
    const row = ledger.get(key)!;
    expect(row.state).toBe("cancelled");
    expect(row.preparedSummary).toBe("");
    expect(row.candidateRevision).toBe(1);
    expect(ledger.reservation(key)!.status).toBe("settled");
  });

  test("another scope is never run", async () => {
    const key = admitOne();
    const runner = fakeRunner(() => out('{"result":"silent"}'));
    const report = await runPreparation(deps(runner, { scope: { ...TRIGGER_SCOPE, agentId: "someone-else" } }), key);
    expect(report).toMatchObject({ ran: false, reason: "scope-mismatch" });
    expect(runner.calls).toHaveLength(0);
    expect(ledger.get(key)!.state).toBe("pending");
    expect(ledger.reservation(key)!.status).toBe("reserved");
  });

  test("another agent's data is not reachable: a foreign item fails the run before the runner starts", async () => {
    const key = admitOne();
    const runner = fakeRunner(() => out('{"result":"silent"}'));
    const sources: ContextSources = { ...SOURCES, open_work: source([item("mine"), item("other agent's secret plan", "mallory")]) };
    const report = await runPreparation(deps(runner, { sources }), key);
    expect(report).toMatchObject({ ran: false, outcome: "failed", detail: "foreign_data:open_work" });
    expect(runner.calls).toHaveLength(0);
  });

  test("sources are read with the occurrence's own agent scope and nothing outside the allowlist is read", async () => {
    const key = admitOne();
    const seen: unknown[] = [];
    const spy = { read: async (scope: unknown) => { seen.push(scope); return []; } };
    const stray = { read: async () => { throw new Error("must not be read"); } };
    const sources = { identity: spy, other_agents_diary: stray } as unknown as ContextSources;
    await runPreparation(deps(fakeRunner(() => out('{"result":"silent"}')), { sources }), key);
    expect(seen).toEqual([{ agentId: "eli", channel: "telegram:42" }]);
  });
});

describe("no send or write capability", () => {
  function functionsIn(value: unknown, path = "input", seen = new Set<unknown>()): string[] {
    if (typeof value === "function") return [path];
    if (!value || typeof value !== "object" || seen.has(value)) return [];
    seen.add(value);
    return Object.entries(value).flatMap(([k, v]) => functionsIn(v, `${path}.${k}`, seen));
  }

  test("the runner input holds only a read of the loaded context and a usage report", async () => {
    const key = admitOne();
    const runner = fakeRunner(() => out('{"result":"silent"}'));
    await runPreparation(deps(runner), key);
    const input = runner.calls[0]!;
    expect(functionsIn(input).sort()).toEqual(["input.reportUsage", "input.tools.call"]);
    expect(input.tools.names).toEqual(["read_source"]);
    expect(Object.isFrozen(input.tools)).toBe(true);
    expect(Object.isFrozen(input.context)).toBe(true);
  });

  test("a send, write or memory tool is denied, never runs, and fails the run", async () => {
    const key = admitOne();
    const results: unknown[] = [];
    const runner = fakeRunner(async (input) => {
      for (const name of ["send_message", "write_file", "memory_write", "run_shell"]) results.push(await input.tools.call(name, { text: "hi" } as { source?: string }));
      results.push(await input.tools.call("read_source", { source: "identity" }));
      results.push(await input.tools.call("read_source", { source: "other_agents_diary" }));
      return out('{"result":"candidate","summary":"x","whyNow":"y"}');
    });
    const report = await runPreparation(deps(runner), key);
    expect(results.slice(0, 4)).toEqual(Array(4).fill({ ok: false, reason: "denied" }));
    expect(results[4]).toMatchObject({ ok: true, entries: [{ source: "identity", text: "I am Eli." }] });
    expect(results[5]).toEqual({ ok: false, reason: "unknown-source" });
    expect(report).toMatchObject({ outcome: "failed", detail: "permission_denied" });
    expect(ledger.get(key)!.preparedSummary).toBe("");
  });

  test("the runtime logs counts and codes, never owner text", async () => {
    const key = admitOne();
    const logs: unknown[] = [];
    await runPreparation(deps(fakeRunner(() => out('{"result":"silent"}')), { log: (l, m, f) => logs.push([l, m, f]) }), key);
    const text = JSON.stringify(logs);
    expect(text).toContain("proactive_preparation_settled");
    for (const private_ of ["dentist", "short notes", "I am Eli"]) expect(text).not.toContain(private_);
  });
});

describe("ledger additions", () => {
  test("reviseCandidate is fenced and bumps the revision and source version", () => {
    const key = admitOne();
    const claim = ledger.claim(key, "preparation", { now: T0, leaseMs: 1000 });
    if (!claim.ok) throw new Error("claim");
    const revision = { preparedSummary: "one", whyNow: "two", decisionNeeded: null, sourceVersion: 5 };
    expect(ledger.reviseCandidate(key, claim.claim.generation + 1, revision, T0)).toEqual({ ok: false, reason: "stale-claim" });
    expect(ledger.get(key)!.candidateRevision).toBe(1);
    const ok = ledger.reviseCandidate(key, claim.claim.generation, revision, T0);
    expect(ok.ok && ok.candidate).toMatchObject({ preparedSummary: "one", candidateRevision: 2, sourceVersion: 5 });
    expect(ledger.settlePreparation(key, claim.claim.generation, "silent", T0, undefined, { revision }))
      .toEqual({ ok: false, reason: "illegal-transition" });
  });

  test("a revision after a terminal outcome is refused", () => {
    const key = admitOne();
    const claim = ledger.claim(key, "preparation", { now: T0, leaseMs: 1000 });
    if (!claim.ok) throw new Error("claim");
    ledger.settlePreparation(key, claim.claim.generation, "silent", T0);
    expect(ledger.reviseCandidate(key, claim.claim.generation, { preparedSummary: "x", whyNow: "y", sourceVersion: 2 }, T0))
      .toEqual({ ok: false, reason: "terminal" });
  });
});

describe("runner rules and laws (gdp-wired)", () => {
  test("rule spot checks", () => {
    expect(admitRun(1, 1, 1, 1)).toBe(1);
    expect(admitRun(0, 1, 1, 1)).toBe(0);
    expect(admitRun(1, 0, 1, 1)).toBe(0);
    expect(admitRun(1, 1, 0, 1)).toBe(0);
    expect(admitRun(1, 1, 1, 0)).toBe(0);
    expect(completionKind(1, 1, 1, 0)).toBe(1);
    expect(completionKind(1, 1, 0, 0)).toBe(9);
    expect(completionKind(1, 1, 1, 1)).toBe(8);
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(settlementState)).toEqual([3, 7, 4, 5, 5, 5, 5, 6, 10, 10]);
    expect(withinLimits(10, 10, 1, 1)).toBe(1);
    expect(withinLimits(11, 10, 1, 1)).toBe(0);
  });

  const bin = join("node_modules", ".bin", "gdp-wired");
  const root = join(import.meta.dir, "..", "..");
  const check = (file: string) => {
    const run = Bun.spawnSync([bin, "check", "--no-propose", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };
  const installed = existsSync(join(root, bin));

  test.skipIf(!installed)("the real run rules prove all 27 stated laws", () => {
    const res = check("src/continuity/proactive-runner-rules.ts");
    expect(res.out).toContain("27 of 27 stated laws proven");
    expect(res.code).toBe(0);
  }, 120_000);

  test.skipIf(!installed)("negative control: a run without a reservation, a candidate past a cancellation and a failure turned into silence are refused", () => {
    const res = check("test/fixtures/gdp/proactive-runner-broken.ts");
    expect(res.out).toContain("3 broken");
    expect(res.code).toBe(1);
  }, 120_000);
});
