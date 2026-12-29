import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AsyncToolRegistry, formatLateResults } from "../../src/agents/async-tool-jobs";
import { TurnRunner, type TurnContext, type TurnEvent } from "../../src/agents/turn-runner";
import type { ProviderMessage, ProviderRequest, ProviderResponse, ProviderToolCall } from "../../src/providers/interface";

const call = (id: string, name: string, input: unknown = {}): ProviderToolCall =>
  ({ id, name, arguments: JSON.stringify(input) });
const reply = (text: string, calls?: ProviderToolCall[]): ProviderResponse =>
  ({ message: { role: "assistant", content: text }, ...(calls ? { tool_calls: calls } : {}) });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Harness { events: TurnEvent[]; requests: ProviderRequest[]; }

async function run(
  script: Array<ProviderResponse | ((messages: ProviderMessage[]) => ProviderResponse)>,
  execute: (call: ProviderToolCall) => Promise<string>,
  extra: Partial<TurnContext> = {},
): Promise<Harness> {
  const requests: ProviderRequest[] = [];
  const ctx: TurnContext = {
    provider: { name: "fixture", query: async (req) => {
      requests.push({ ...req, messages: structuredClone(req.messages) });
      const next = script[Math.min(requests.length - 1, script.length - 1)]!;
      return typeof next === "function" ? next(req.messages) : next;
    } },
    agentName: "async-fixture", sessionId: "session-async", cwd: ".", mode: "edit",
    messages: [{ role: "user", content: "start" }],
    tools: [], policy: null, limits: { maxIterations: 8 }, execute,
    ...extra,
  };
  const events: TurnEvent[] = [];
  for await (const event of new TurnRunner().run(ctx)) events.push(event);
  return { events, requests };
}

const resultsOf = (h: Harness) => h.events.filter((e) => e.type === "tool-result") as Extract<TurnEvent, { type: "tool-result" }>[];

describe("asynchronous tool calls (#1469)", () => {
  test("two slow eligible calls finish in about the time of the slower one, results in call order", async () => {
    const started: string[] = [];
    const t0 = Date.now();
    const h = await run(
      [reply("", [call("a", "read"), call("b", "grep")]), reply("done")],
      async (c) => { started.push(c.id); await sleep(c.id === "a" ? 150 : 100); return `out-${c.id}`; },
      { asyncTools: { limits: { thresholdMs: 2000 } } },
    );
    expect(Date.now() - t0).toBeLessThan(240);
    expect(started).toEqual(["a", "b"]);
    expect(resultsOf(h).map((r) => [r.call.id, r.result])).toEqual([["a", "out-a"], ["b", "out-b"]]);
  });

  test("without the switch the calls run one after another", async () => {
    let running = 0, peak = 0;
    await run([reply("", [call("a", "read"), call("b", "read")]), reply("done")], async () => {
      peak = Math.max(peak, ++running); await sleep(20); running--; return "ok";
    });
    expect(peak).toBe(1);
  });

  test("a call past the threshold returns a job id, the model keeps its tools and the late result arrives once, not in the user role", async () => {
    const h = await run(
      [
        reply("", [call("slow", "bash", { command: "sleep" }), call("fast", "read")]),
        reply("", [call("w", "background_jobs_wait", { max_seconds: 2 })]),
        reply("finished"),
      ],
      async (c) => { if (c.id === "slow") { await sleep(120); return "slow-out"; } return "fast-out"; },
      { asyncTools: { limits: { thresholdMs: 30 } } },
    );
    const byId = Object.fromEntries(resultsOf(h).map((r) => [r.call.id, r.result]));
    expect(byId.slow).toContain("[async job aj_1 started");
    expect(byId.fast).toBe("fast-out");
    expect(byId.w).toContain("Job aj_1 for call slow (bash, completed");
    expect(byId.w).toContain("slow-out");
    // Each tool-call id has exactly one tool message.
    const last = h.requests.at(-1)!.messages;
    const toolIds = last.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(new Set(toolIds).size).toBe(toolIds.length);
    // The wait delivered the result, so no second entry follows it.
    expect(last.filter((m) => typeof m.content === "string" && m.content.includes("slow-out") && m.role !== "tool")).toHaveLength(0);
    expect(h.requests[1]!.tools).toBeUndefined();
  });

  test("a late result reaches the model at the next round boundary as untrusted system output", async () => {
    const h = await run(
      [
        reply("", [call("slow", "read"), call("fast", "glob")]),
        reply("", [call("again", "write")]),
        reply("finished"),
      ],
      async (c) => {
        if (c.id === "slow") { await sleep(60); return "late-out"; }
        if (c.id === "again") await sleep(90);
        return "ok";
      },
      { asyncTools: { limits: { thresholdMs: 20 } } },
    );
    await sleep(0);
    const third = h.requests[2]!.messages;
    const entry = third.find((m) => m.role === "system" && typeof m.content === "string" && m.content.includes("late-out"));
    expect(entry).toBeDefined();
    expect(String(entry!.content)).toContain("untrusted tool output");
    expect(third.some((m) => m.role === "user" && String(m.content).includes("late-out"))).toBe(false);
    expect(h.events.some((e) => e.type === "async-result")).toBe(true);
  });

  test("a turn does not end with a job pending: it waits, then reports the outcome", async () => {
    const h = await run(
      [reply("", [call("slow", "read")]), reply("I will stop now"), reply("final")],
      async () => { await sleep(80); return "late-out"; },
      { asyncTools: { limits: { thresholdMs: 20, endWaitMs: 1000 } } },
    );
    const second = h.requests.at(-1)!.messages;
    expect(second.some((m) => m.role === "system" && String(m.content).includes("late-out"))).toBe(true);
    expect(h.events.at(-1)).toMatchObject({ type: "done" });
  });

  test("with no chat owner a job that outlives the end wait is cancelled and reported", async () => {
    const h = await run(
      [reply("", [call("slow", "read")]), reply("stop"), reply("final")],
      () => new Promise<string>(() => undefined),
      { asyncTools: { limits: { thresholdMs: 20, endWaitMs: 50 } } },
    );
    const last = h.requests.at(-1)!.messages;
    expect(last.some((m) => m.role === "system" && String(m.content).includes("cancelled"))).toBe(true);
  });

  test("a job label masks credentials in the command", async () => {
    const h = await run(
      [
        reply("", [call("slow", "bash", { command: "curl -H 'Authorization: Bearer sk-secret-123' https://x.test" })]),
        reply("", [call("l", "background_jobs_list", {})]),
        reply("done"),
      ],
      async () => { await sleep(150); return "out"; },
      { asyncTools: { limits: { thresholdMs: 20 } } },
    );
    const all = JSON.stringify(h.requests.flatMap((r) => r.messages.filter((m) => m.role === "system" || m.role === "tool"))) + resultsOf(h).map((r) => r.result).join("\n");
    expect(all).not.toContain("sk-secret-123");
  });

  test("a job still running at the iteration cap is settled and reported, not dropped", async () => {
    const h = await run(
      [
        reply("", [call("slow", "read")]),
        reply("", [call("again", "glob")]),
        reply("wrap-up"),
      ],
      async (c) => { if (c.id === "slow") { await sleep(120); return "cap-late-out"; } return "ok"; },
      { asyncTools: { limits: { thresholdMs: 20, endWaitMs: 1000 } }, limits: { maxIterations: 2 } },
    );
    const done = h.events.at(-1) as Extract<TurnEvent, { type: "done" }>;
    expect(JSON.stringify(done.response.message.content)).toContain("cap-late-out");
  });

  test("eligibility is closed: a write between reads runs alone, in call order", async () => {
    const order: string[] = [];
    let running = 0, peak = 0;
    await run(
      [reply("", [call("r1", "read"), call("w", "write"), call("r2", "read")]), reply("done")],
      async (c) => { order.push(c.id); peak = Math.max(peak, ++running); await sleep(20); running--; return "ok"; },
      { asyncTools: { limits: { thresholdMs: 2000 } } },
    );
    expect(order).toEqual(["r1", "w", "r2"]);
    expect(peak).toBe(1);
  });

  test("a guard that refuses a call stops it before it starts", async () => {
    const executed: string[] = [];
    const h = await run(
      [reply("", [call("a", "read"), call("b", "web_fetch")]), reply("done")],
      async (c) => { executed.push(c.id); return "ok"; },
      { asyncTools: {}, guard: (name) => ({ allow: name !== "web_fetch", message: "no" }) },
    );
    expect(executed).toEqual(["a"]);
    expect(resultsOf(h).find((r) => r.call.id === "b")).toMatchObject({ blocked: true });
  });

  test("a failed call returns its own error and the others continue", async () => {
    const h = await run(
      [reply("", [call("a", "read"), call("b", "read")]), reply("done")],
      async (c) => { if (c.id === "a") throw new Error("boom"); return "ok-b"; },
      { asyncTools: {} },
    );
    expect(resultsOf(h).map((r) => r.result)).toEqual(["Error: boom", "ok-b"]);
  });

  test("when the window is full the extra call runs after the others", async () => {
    let running = 0, peak = 0;
    await run(
      [reply("", [call("a", "read"), call("b", "read"), call("c", "read")]), reply("done")],
      async () => { peak = Math.max(peak, ++running); await sleep(20); running--; return "ok"; },
      { asyncTools: { limits: { maxWindow: 2, thresholdMs: 2000 } } },
    );
    expect(peak).toBe(2);
  });

  test("a wait is cut to the configured maximum and an unknown id is reported as lost", async () => {
    const h = await run(
      [reply("", [call("w", "background_jobs_wait", { job_ids: ["aj_9"], max_seconds: 999 })]), reply("done")],
      async () => "unused",
      { asyncTools: { limits: { waitMaxMs: 30 } } },
    );
    expect(resultsOf(h)[0]!.result).toContain("aj_9 is not known here");
  });

  test("a job can be listed and cancelled; its cancelled outcome is delivered once", async () => {
    const registry = new AsyncToolRegistry({ thresholdMs: 10, endWaitMs: 50 });
    const scope = registry.forOwner("owner");
    const stopped: string[] = [];
    const outcome = await scope.start({
      callId: "c1", tool: "read", label: "read x",
      run: () => new Promise<string>(() => undefined), onStop: () => { stopped.push("c1"); },
    })!;
    expect(outcome).toMatchObject({ kind: "job", id: "aj_1" });
    expect(scope.list()).toHaveLength(1);
    expect(scope.cancel("aj_1")).toContain("Cancelled");
    expect(stopped).toEqual(["c1"]);
    const first = scope.drainFinished();
    expect(first).toHaveLength(1);
    expect(first[0]!.status).toBe("cancelled");
    expect(scope.drainFinished()).toHaveLength(0);
    expect(scope.cancel("aj_1")).toContain("lost");
    expect(formatLateResults(first)).toContain("untrusted");
  });

  test("a job past its time limit is reported as timed out", async () => {
    const scope = new AsyncToolRegistry({ thresholdMs: 10, jobTimeoutMs: 40 }).forOwner("o");
    const outcome = await scope.start({ callId: "c", tool: "read", label: "l", run: () => new Promise<string>(() => undefined) })!;
    expect(outcome.kind).toBe("job");
    await scope.wait(undefined, 500);
    const [job] = scope.drainFinished();
    expect(job!.status).toBe("timed_out");
  });

  test("a still-running job at turn end goes to the chat registry when it takes it", async () => {
    const scope = new AsyncToolRegistry({ thresholdMs: 10, endWaitMs: 30 }).forOwner("chat");
    await scope.start({
      callId: "c", tool: "bash", label: "bash sleep",
      run: () => new Promise<string>(() => undefined), handOver: () => "bg_7",
    })!;
    const settled = await scope.settleAtTurnEnd();
    expect(settled.handedOver).toHaveLength(1);
    expect(settled.handedOver[0]!.output).toContain("bg_7");
    expect(scope.mustSettleBeforeEnd()).toBe(false);
  });

  test("the promoted-job cap holds: a call with no room keeps the loop until it ends", async () => {
    const scope = new AsyncToolRegistry({ thresholdMs: 10, maxPromoted: 1 }).forOwner("o");
    const first = await scope.start({ callId: "a", tool: "read", label: "a", run: () => new Promise<string>(() => undefined) })!;
    expect(first.kind).toBe("job");
    const second = await scope.start({ callId: "b", tool: "read", label: "b", run: async () => { await sleep(40); return "b-out"; } })!;
    expect(second).toEqual({ kind: "done", text: "b-out" });
    scope.cancelAll();
  });
});

describe("lifecycle laws (gdp-wired)", () => {
  const bin = join("node_modules", ".bin", "gdp-wired");
  const root = join(import.meta.dir, "..", "..");
  const check = (file: string) => {
    const run = Bun.spawnSync([bin, "check", "--no-propose", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };
  const installed = existsSync(join(root, bin));

  test.skipIf(!installed)("the real rules prove all ten laws", () => {
    const res = check("src/agents/async-tool-rules.ts");
    expect(res.out).toContain("10 of 10 stated laws proven");
    expect(res.code).toBe(0);
  }, 120_000);

  test.skipIf(!installed)("negative control: a second delivery, a start past the cap and a turn ending with a job are refused", () => {
    const res = check("test/fixtures/gdp/async-tool-rules-broken.ts");
    expect(res.out).toContain("4 broken");
    expect(res.code).toBe(1);
  }, 120_000);
});
