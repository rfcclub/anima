/**
 * rfcclub/anima#883: a worker model whose tools return nothing is a provider/tool fault, not a blocked task. The
 * lane keeps the tree, does not block the work, and runs the next session on the configured fallback provider.
 *
 * The routing tests use a scripted executor; the end-to-end test runs the real loop and real tools. It injects the
 * workspace and tool seams, because whether this host can prove the sandbox write boundary is not what it tests.
 */

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionExecutor, toolFaultNextProvider, useFallbackProvider, type ExecutorDeps } from "../../src/work/executor";
import { createWorkHandler, type SessionExecutor, type SessionResult } from "../../src/work/consumer";
import { approvedSnapshot } from "../helpers/approved-issue";
import { issueDigest12 } from "../../src/work/approval";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore, type WorkRecord } from "../../src/work/store";
import type { Provider, ProviderRequest, ProviderResponse, ProviderToolCall } from "../../src/providers/interface";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";

const BODY = "An approved intent";
const DIGEST = issueDigest12(BODY);

let dir: string;
let store: WorkStore;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "work-tool-fault-")));
  store = WorkStore.open(":memory:", { rootBase: join(dir, "roots") });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function newWork(): WorkRecord {
  return store.createWork({ repo: "rfcclub/anima", issue: 883, approvedDigest: DIGEST, config: loadWorkConfig({}) }).work;
}

/** A scripted executor: each session returns the next result, in order. */
function scripted(results: SessionResult[]): SessionExecutor & { sessions: number } {
  const executor = {
    sessions: 0,
    ready: () => ({ ok: true as const }),
    async runSession() {
      executor.sessions += 1;
      return results.shift() ?? { stopCause: "max_reached", iterations: 1, execMs: 1, cessation: "proven" as const };
    },
  };
  return executor;
}

function handlerFor(executor: SessionExecutor) {
  return createWorkHandler({
    store, executor, heartbeatMs: 1_000,
    github: {
      issue: async () => ({ title: "T", body: BODY }),
      issueState: async () => approvedSnapshot("T", BODY),
    } as never,
    collectEvidence: async () => ({ ok: false, reason: "no pull request" }),
  });
}

const job = (work: WorkRecord) => ({
  id: "job-1", type: "start-work", target: { repo: work.repo, kind: "issue", number: work.issue },
  workRef: `${work.workId}.${DIGEST}`,
});
const jobs = { heartbeat: async () => ({}), release: async () => ({}) };

describe("a classified tool fault", () => {
  test("keeps the work open and hands it back for a fallback session instead of blocking it", async () => {
    const work = newWork();
    const executor = scripted([{ stopCause: "tool_fault", toolFault: { nextProvider: "fallback" }, iterations: 3, execMs: 100, cessation: "proven" }]);
    const outcome = await handlerFor(executor).run({ worker: "finn", claim: { id: "claim-1", jobId: "job-1" }, job: job(work), jobs } as never);
    expect(outcome).toEqual({ kind: "release" });
    const current = store.getWork(work.workId)!;
    expect(current.state).toBe("checkpointed");
    expect(current.blockedReason).toBeNull();
    expect(store.listSessions(work.workId)[0]!.stopCause).toBe("tool_fault");
    expect(store.listEvents(work.workId).some((event) => event.kind === "tool-fault-retry")).toBe(true);
  });

  test("blocks the work only once the fallback session was the one that faulted", async () => {
    const work = newWork();
    const executor = scripted([{ stopCause: "tool_fault", toolFault: { nextProvider: "none" }, iterations: 3, execMs: 100, cessation: "proven" }]);
    const outcome = await handlerFor(executor).run({ worker: "finn", claim: { id: "claim-1", jobId: "job-1" }, job: job(work), jobs } as never);
    expect(outcome).toEqual({ kind: "report", report: { outcome: "failed" } });
    const current = store.getWork(work.workId)!;
    expect(current.state).toBe("blocked");
    expect(current.blockedReason).toContain("empty results");
  });
});

describe("the fallback decision", () => {
  test("a fault on the pinned provider asks for the fallback; a fallback session's own fault does not", () => {
    expect(toolFaultNextProvider({ hasFallback: true, ranOnFallback: false })).toBe("fallback");
    expect(toolFaultNextProvider({ hasFallback: true, ranOnFallback: true })).toBe("none");
    expect(toolFaultNextProvider({ hasFallback: false, ranOnFallback: false })).toBe("none");
  });

  test("the next session runs on the fallback only while the fault has not had its fallback session", () => {
    const work = newWork();
    const deps = { fallbackProvider: () => {}, store };
    expect(useFallbackProvider(deps, work)).toBe(false); // no fault yet
    store.appendEvent(work.workId, "tool-fault-retry", { next: "fallback" });
    expect(useFallbackProvider(deps, work)).toBe(true);
    store.appendEvent(work.workId, "tool-fault-fallback-session", {});
    expect(useFallbackProvider(deps, work)).toBe(false); // that fault is answered
    store.appendEvent(work.workId, "tool-fault-retry", { next: "fallback" });
    expect(useFallbackProvider(deps, work)).toBe(true); // a later fault is owed its own fallback session
    expect(useFallbackProvider({ store }, work)).toBe(false); // nothing configured: nothing to try
  });
});

describe("a real session whose tools return nothing", () => {
  let source: string;
  let tree: string;
  let sessions: SessionStore;
  let manager: SessionManager;
  let work: WorkRecord;

  beforeEach(() => {
    source = join(dir, "source");
    tree = join(dir, "tree");
    mkdirSync(source);
    mkdirSync(tree);
    git(source, "init", "-q", "-b", "main");
    git(tree, "init", "-q", "-b", "work/883");
    writeFileSync(join(source, "README.md"), "hello\n");
    writeFileSync(join(source, "empty.txt"), "");
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "first");
    sessions = new SessionStore(join(dir, "sessions.db"));
    manager = new SessionManager({ store: sessions, maxTokens: 200_000 });
    work = newWork();
  });
  afterEach(() => sessions.close());

  /** The prepared workspace, without running Git: this test is about the session, not the clone. */
  const prepared = async () => ({ root: work.root, tree, gitDir: join(tree, ".git"), tmp: join(dir, "tmp"), home: join(dir, "home"), branch: work.branch, created: true });
  test("is a tool fault, leaves the work open, and the next session runs on the fallback provider", async () => {
    const primary = emptyToolProvider("agnes");
    const fallback = doneProvider("yolo");
    let fallbackBuilds = 0;
    const executor = createSessionExecutor({
      store, sessionStore: sessions, sessionManager: manager,
      createProvider: async () => primary,
      fallbackProvider: async () => { fallbackBuilds += 1; return { provider: fallback, model: "yolo-1", type: "yolo" }; },
      loadIdentity: async () => ({ name: "finn", label: "Finn" }),
      issue: async () => ({ title: "T", body: BODY }),
      cloneSource: () => source,
      // The write boundary is not proven on every host; this test is about the fault classification, not the probe.
      ready: () => ({ ok: true as const }),
      prepare: prepared as never,
      createTools: emptyTools as never,
      perToolCallMs: 10_000,
      parentEnv: { PATH: process.env.PATH },
      handoffTurns: 0,
    } satisfies ExecutorDeps);

    const handler = handlerFor(executor);
    await handler.run({ worker: "finn", claim: { id: "claim-1", jobId: "job-1" }, job: job(work), jobs } as never);

    // The session is classified as a provider/tool fault, and the work is handed back - not blocked.
    const [firstSession] = store.listSessions(work.workId);
    expect(store.getSession(firstSession!.sessionId)?.stopCause).toBe("tool_fault");
    expect(store.getWork(work.workId)!.state).not.toBe("blocked");
    expect(store.getWork(work.workId)!.blockedReason).toBeNull();
    // Every call's result is in the store, so a degenerate session is visible from the work store alone.
    const results = store.listEvents(work.workId).filter((event) => event.kind === "tool-result")
      .map((event) => event.detail as { tool: string; outcome: string; durationMs: number });
    expect(results.length).toBeGreaterThanOrEqual(5);
    expect(results.every((result) => result.outcome === "empty")).toBe(true);
    expect(results.every((result) => typeof result.durationMs === "number")).toBe(true);
    expect(new Set(results.map((result) => result.tool))).toEqual(new Set(["bash", "read"]));

    // The next session runs on the configured fallback, in the same tree.
    await handler.run({ worker: "finn", claim: { id: "claim-2", jobId: "job-1" }, job: job(work), jobs } as never);
    expect(fallbackBuilds).toBe(1);
    expect(fallback.requests.length).toBeGreaterThan(0);
    expect(store.listEvents(work.workId).some((event) => event.kind === "tool-fault-fallback-session")).toBe(true);
    expect(store.listSessions(work.workId)).toHaveLength(2);
  }, 60_000);
});

describe("a prewalk work whose walker faulted", () => {
  let source: string;
  let tree: string;
  let sessions: SessionStore;
  let manager: SessionManager;
  let work: WorkRecord;

  /** The same work, but with a walker model, so the session would start in the prewalk walker phase. */
  const prewalkWork = (): WorkRecord => store.createWork({
    repo: "rfcclub/anima", issue: 883, approvedDigest: DIGEST,
    config: loadWorkConfig({ walker: { provider: "strong-walk", model: "walk-opus" } }),
  }).work;

  beforeEach(() => {
    source = join(dir, "source");
    tree = join(dir, "tree");
    mkdirSync(source);
    mkdirSync(tree);
    git(source, "init", "-q", "-b", "main");
    writeFileSync(join(source, "README.md"), "hello\n");
    writeFileSync(join(source, "empty.txt"), "");
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "first");
    sessions = new SessionStore(join(dir, "sessions.db"));
    manager = new SessionManager({ store: sessions, maxTokens: 200_000 });
    work = prewalkWork();
  });
  afterEach(() => sessions.close());

  test("runs the whole fallback session on the fallback, never the pinned or walker model again", async () => {
    // Both the walker and the executor model are broken: only the fallback can answer.
    const pinned = emptyToolProvider("agnes");
    const walker = emptyToolProvider("walk");
    const fallback = doneProvider("yolo");
    let fallbackBuilds = 0;
    const created: string[] = [];
    const executor = createSessionExecutor({
      store, sessionStore: sessions, sessionManager: manager,
      createProvider: async (w) => { created.push(w.model); return w.model === "walk-opus" ? walker : pinned; },
      fallbackProvider: async () => { fallbackBuilds += 1; return { provider: fallback, model: "yolo-1", type: "yolo" }; },
      loadIdentity: async () => ({ name: "finn", label: "Finn" }),
      issue: async () => ({ title: "T", body: BODY }),
      cloneSource: () => source,
      ready: () => ({ ok: true as const }),
      prepare: (async () => ({ root: work.root, tree, gitDir: join(tree, ".git"), tmp: join(dir, "tmp"), home: join(dir, "home"), branch: work.branch, created: true })) as never,
      createTools: emptyTools as never,
      perToolCallMs: 10_000,
      parentEnv: { PATH: process.env.PATH },
      handoffTurns: 0,
    } satisfies ExecutorDeps);

    // The previous session of this work stopped on a tool fault (rfcclub/anima#883), so this one is owed the fallback.
    store.appendEvent(work.workId, "tool-fault-retry", { sessionId: "earlier", next: "fallback" });

    const handler = handlerFor(executor);
    await handler.run({ worker: "finn", claim: { id: "claim-2", jobId: "job-1" }, job: job(work), jobs } as never);

    // The fallback answered, and neither the walker nor the pinned executor was built or called again: prewalk's
    // walker phase and its swap would have handed the session back to the model that faulted (rfcclub/anima#883).
    expect(fallbackBuilds).toBe(1);
    expect(fallback.requests.length).toBeGreaterThan(0);
    expect(created).toEqual([]);
    expect(walker.requests).toHaveLength(0);
    expect(pinned.requests).toHaveLength(0);
    const events = store.listEvents(work.workId);
    expect(events.some((event) => event.kind === "prewalk-fallback-executor")).toBe(true);
    expect(events.some((event) => event.kind === "prewalk-swap")).toBe(false);
  }, 60_000);
});

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd, env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

const call = (id: string, name: string, args: Record<string, unknown>): ProviderToolCall => ({ id, name, arguments: JSON.stringify(args) });

/** Tools whose every call returns empty output: the degenerate model#883 describes. */
function emptyTools() {
  return {
    definitions: [
      { name: "bash", description: "run", parameters: { type: "object", properties: {}, required: [] } },
      { name: "read", description: "read", parameters: { type: "object", properties: {}, required: [] } },
    ],
    execute: async () => "",
    executeWithOutcome: async () => ({ text: "", ok: true }),
    stopAll: async () => ({ proven: true, swept: [], survivors: [] }),
  };
}

/** A model whose every turn asks for two tools that return nothing, so every call has an empty result. */
function emptyToolProvider(name: string): Provider & { requests: ProviderRequest[] } {
  const requests: ProviderRequest[] = [];
  let n = 0;
  return {
    name, requests,
    async query(request: ProviderRequest): Promise<ProviderResponse> {
      requests.push(request);
      n += 1;
      return {
        message: { role: "assistant", content: `<LOOP reason="reading ${n}" />` },
        tool_calls: [call(`b${n}`, "bash", { command: "true" }), call(`r${n}`, "read", { path: "empty.txt" })],
      };
    },
  };
}

/** The fallback model; its own answer does not matter, only that the turn reached it. */
function doneProvider(name: string): Provider & { requests: ProviderRequest[] } {
  const requests: ProviderRequest[] = [];
  return {
    name, requests,
    async query(request: ProviderRequest): Promise<ProviderResponse> {
      requests.push(request);
      return { message: { role: "assistant", content: '<DONE reason="nothing to do" />' } };
    },
  };
}
