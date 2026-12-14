import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLoopMode, type LoopHostTools } from "../../src/agents/loop";
import type { LoadedAgent } from "../../src/agents/loader";
import { NullMemoryAdapter } from "../../src/memory/null-adapter";
import { SessionStore } from "../../src/memory/session-store";
import type { Provider, ProviderToolCall } from "../../src/providers/interface";
import { SessionManager } from "../../src/session/manager";
import { loadWorkConfig } from "../../src/work/config";
import { createLoopHost } from "../../src/work/runner";
import { WorkStore } from "../../src/work/store";

let dir: string;
let workStore: WorkStore;
let sessions: SessionStore;
let manager: SessionManager;
let workId: string;
let workSessionId: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "work-observe-"));
  dbPath = join(dir, "work.db");
  workStore = WorkStore.open(dbPath, { rootBase: join(dir, "roots") });
  const work = workStore.createWork({ repo: "test/repo", issue: 1, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work;
  workId = work.workId;
  const reservation = workStore.reserveSession(workId, { jobId: "job-1", claimId: "claim-1" });
  if (!reservation.ok) throw new Error("failed to reserve work session");
  workSessionId = reservation.session.sessionId;
  sessions = new SessionStore(join(dir, "sessions.db"));
  manager = new SessionManager({ store: sessions, maxTokens: 100_000 });
});
afterEach(() => { sessions.close(); workStore.close(); rmSync(dir, { recursive: true, force: true }); });

function agent(): LoadedAgent {
  return {
    name: "finn", label: "Finn", roomDir: dir, geneContent: "core", soulContent: "soul", soulPath: join(dir, "soul"),
    sessionContextFiles: [], additionalContent: [], memoryAdapter: new NullMemoryAdapter(),
    config: { provider: { type: "fake", model: "fake", modeMap: {} }, policy: { allowedRoots: [], readOnlyRoots: [], allowedTools: [] }, session: { defaultMode: "auto", compactThreshold: 60000 } },
  } as unknown as LoadedAgent;
}
function provider(calls: ProviderToolCall[]): Provider {
  let n = 0;
  return { name: "fake", async query() {
    return n++ === 0
      ? { message: { role: "assistant", content: "work" }, tool_calls: calls }
      : { message: { role: "assistant", content: '<DONE reason="finished" />' } };
  } } as Provider;
}
function call(name: string): ProviderToolCall {
  return { id: "sensitive-call-id", name, arguments: '{"content":"secret-argument-sentinel"}' };
}
function toolEvents() { return workStore.listEvents(workId).filter((e) => e.kind === "tool-started"); }
function host(tools: LoopHostTools) {
  return { ...createLoopHost(workStore, workId, async () => "checked", { workSessionId }), tools };
}

describe("work tool observability", () => {
  test("each call is recorded before execution with distinct step and work session IDs", async () => {
    const snapshots: number[] = [];
    const observer = new Database(dbPath, { readonly: true });
    const tools: LoopHostTools = { definitions: [], async execute() {
      const row = observer.query("SELECT count(*) AS count FROM work_events WHERE work_id = ? AND kind = 'tool-started'").get(workId) as { count: number };
      snapshots.push(row.count);
      return "ok";
    } };
    try {
      await runLoopMode(agent(), "goal", provider([call("bash"), call("read"), call("write"), call("edit"), call("publish")]), manager, sessions, { host: host(tools), maxIterations: 2 });
    } finally { observer.close(); }
    const details = toolEvents().map(e => e.detail as { stepId: string; conversationSessionId: string; workSessionId: string; iteration: number; tool: string });
    expect(snapshots).toEqual([1, 2, 3, 4, 5]);
    expect(details.map(d => d.tool)).toEqual(["bash", "read", "write", "edit", "publish"]);
    expect(details.map(d => d.workSessionId)).toEqual(Array(5).fill(workSessionId));
    expect(details.map(d => d.iteration)).toEqual([1, 1, 1, 1, 1]);
    expect(new Set(details.map(d => d.stepId)).size).toBe(5);
    expect(new Set(details.map(d => d.conversationSessionId)).size).toBe(1);
  });

  test("untrusted names, arguments and tool output are not copied into events", async () => {
    const tools: LoopHostTools = { definitions: [], async execute() { return "secret-result-sentinel"; } };
    await runLoopMode(agent(), "goal", provider([call("secret-name-sentinel"), call(null as unknown as string)]), manager, sessions, { host: host(tools), maxIterations: 2 });
    const events = toolEvents();
    expect(events).toHaveLength(2);
    expect(events.map(e => (e.detail as { tool: string }).tool)).toEqual(["unknown", "unknown"]);
    const serialized = JSON.stringify(events);
    for (const secret of ["secret-argument-sentinel", "secret-result-sentinel", "secret-name-sentinel", "sensitive-call-id"]) expect(serialized).not.toContain(secret);
  });

  test("a throwing tool retains its event and its unknown marker", async () => {
    const tools: LoopHostTools = { definitions: [], async execute() { throw new Error("secret-result-sentinel"); } };
    await runLoopMode(agent(), "goal", provider([call("write")]), manager, sessions, { host: host(tools), maxIterations: 2 });
    const events = toolEvents();
    expect(events).toHaveLength(1);
    const detail = events[0]!.detail as { stepId: string; tool: string };
    expect(detail.tool).toBe("write");
    expect(workStore.openSteps(workId).map(s => s.id)).toEqual([detail.stepId]);
    expect(JSON.stringify(events)).not.toContain("secret-result-sentinel");
  });

  test("a result event is recorded per call with its outcome and duration", async () => {
    const tools: LoopHostTools = { definitions: [], async execute(call) {
      if (call.name === "bash") throw new Error("boom");
      return call.name === "read" ? "" : "some output";
    } };
    await runLoopMode(agent(), "goal", provider([call("bash"), call("read"), call("write")]), manager, sessions, { host: host(tools), maxIterations: 2 });
    const results = workStore.listEvents(workId).filter((e) => e.kind === "tool-result").map((e) => e.detail as {
      tool: string; outcome: string; durationMs: number; stepId: string; workSessionId: string;
    });
    expect(results.map((r) => [r.tool, r.outcome])).toEqual([["bash", "error"], ["read", "empty"], ["write", "ok"]]);
    expect(results.every((r) => typeof r.durationMs === "number" && r.durationMs >= 0)).toBe(true);
    expect(results.every((r) => r.workSessionId === workSessionId)).toBe(true);
    const started = toolEvents().map((e) => (e.detail as { stepId: string }).stepId);
    expect(results.map((r) => r.stepId)).toEqual(started);
    expect(JSON.stringify(results)).not.toContain("secret-result-sentinel");
  });

  test("several consecutive empty tool results across tools stop the session as tool_fault, not blocked", async () => {
    const tools: LoopHostTools = { definitions: [], async execute() { return ""; } };
    const steps: ProviderToolCall[][] = Array.from({ length: 6 }, (_, i) => [call("bash"), call("read"), call("edit")].map((c, j) => ({ ...c, id: `c${i}-${j}` })));
    let n = 0;
    const emptyProvider = { name: "fake", async query() {
      return { message: { role: "assistant", content: '<DONE reason="blocked: tools return empty results" />' }, tool_calls: steps[n++] ?? [] };
    } } as Provider;
    const result = await runLoopMode(agent(), "goal", emptyProvider, manager, sessions, { host: host(tools), maxIterations: 10 });
    expect(result.exitReason).toBe("tool_fault");
    // It stops as soon as the streak is proven instead of running the whole session out.
    expect(result.iterations).toBeLessThan(10);
    expect(n).toBe(2);
  });

  test("a worker reporting that its tools return nothing is a tool fault, not a blocked task", async () => {
    const tools: LoopHostTools = { definitions: [], async execute() { return "ok"; } };
    const reporter = { name: "fake", async query() {
      return { message: { role: "assistant", content: '<DONE reason="blocked: the bash and read tools return empty results" />' } };
    } } as Provider;
    const result = await runLoopMode(agent(), "goal", reporter, manager, sessions, {
      host: host(tools), maxIterations: 2, cleanWorkPrompt: { full: "prompt", staticPrefix: "p", staticHash: "h" },
    });
    expect(result.exitReason).toBe("tool_fault");
  });

  test("a genuine blocker is still reported as blocked", async () => {
    const tools: LoopHostTools = { definitions: [], async execute() { return "ok"; } };
    const blocked = { name: "fake", async query() {
      return { message: { role: "assistant", content: '<DONE reason="blocked: the fixture the test needs does not exist" />' } };
    } } as Provider;
    const result = await runLoopMode(agent(), "goal", blocked, manager, sessions, {
      host: host(tools), maxIterations: 2, cleanWorkPrompt: { full: "prompt", staticPrefix: "p", staticHash: "h" },
    });
    expect(result.exitReason).toBe("blocked");
  });

  test("a blocker that merely mentions a tool and a separate empty-output phrase still blocks", async () => {
    const tools: LoopHostTools = { definitions: [], async execute() { return "ok"; } };
    for (const reason of [
      "blocked: the edit command is blocked, no output from CI",
      "blocked: the fixture file is missing; write command needs blank output",
    ]) {
      const blocked = { name: "fake", async query() {
        return { message: { role: "assistant", content: `<DONE reason="${reason}" />` } };
      } } as Provider;
      const result = await runLoopMode(agent(), "goal", blocked, manager, sessions, {
        host: host(tools), maxIterations: 2, cleanWorkPrompt: { full: "prompt", staticPrefix: "p", staticHash: "h" },
      });
      expect(result.exitReason).toBe("blocked");
    }
  });

  test("an event write failure rolls back its marker and does not invoke the tool", async () => {
    const db = new Database(dbPath);
    db.run("CREATE TRIGGER fail_tool_event BEFORE INSERT ON work_events WHEN NEW.kind = 'tool-started' BEGIN SELECT RAISE(ABORT, 'event unavailable'); END");
    let invoked = 0;
    const tools: LoopHostTools = { definitions: [], async execute() { invoked++; return "ok"; } };
    try {
      await runLoopMode(agent(), "goal", provider([call("bash")]), manager, sessions, { host: host(tools), maxIterations: 2 });
      const row = db.query("SELECT count(*) AS count FROM work_steps WHERE work_id = ? AND kind = 'tool'").get(workId) as { count: number };
      expect(invoked).toBe(0);
      expect(row.count).toBe(0);
      expect(toolEvents()).toEqual([]);
    } finally { db.close(); }
  });
});
