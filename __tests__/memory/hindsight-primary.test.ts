import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRoomConfig, type RoomConfig } from "../../src/config/types";
import type { MemoryAdapter, MemoryEntry } from "../../src/memory/adapter";
import type { AgentMemoryEntry, AgentMemoryStore } from "../../src/memory/contract";
import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import { DedicatedEpisodicStore } from "../../src/memory/dedicated-episodic-store";
import { backfillHindsightMemories } from "../../src/memory/hindsight-backfill";
import type { HindsightLog } from "../../src/memory/hindsight-adapter";
import {
  HindsightRetainStateStore,
  memoryDocumentId,
  wrapStoreWithHindsightPrimary,
  type HindsightPrimaryStoreExtras,
} from "../../src/memory/hindsight-primary";
import { HybridMemoryAdapter, withHindsight } from "../../src/memory/hybrid-adapter";
import { createAgentMemoryStore } from "../../src/memory/store-registry";
import { AnimaContinuityService } from "../../src/identity-runtime/continuity-service";
import { storeDirectRecall } from "../../src/identity-runtime/direct-recall";
import { ProjectionGrantStore } from "../../src/identity-runtime/projection-grant-store";
import { executeTool } from "../../src/tools/executor";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeHindsightConfig(dir: string, apiToken = "SUPER-SECRET-TOKEN-764"): string {
  const path = join(dir, "hindsight.json");
  writeFileSync(path, JSON.stringify({ apiUrl: "http://127.0.0.1:8899", apiToken }), "utf8");
  return path;
}

function makeRoomConfig(overrides: {
  agent?: string;
  dbPath?: string;
  hindsightBank?: string;
  hindsightPrimary?: boolean;
  hindsightTimeoutMs?: number;
}): RoomConfig {
  const agent = overrides.agent ?? "alpha";
  return {
    identity: { name: agent, label: "Alpha" },
    provider: { type: "claude", model: "sonnet" },
    policy: { allowedRoots: [], readOnlyRoots: [], allowedTools: ["anima_recall", "anima_remember"] },
    session: { defaultMode: "auto", autoModeOptIn: true, compactThreshold: 60_000 },
    boot: { gene: "GENE.md", sessionContext: [] },
    memory: {
      type: "shared",
      crossSessionBootstrap: true,
      ...(overrides.hindsightBank ? { hindsightBank: overrides.hindsightBank } : {}),
      ...(overrides.hindsightPrimary !== undefined ? { hindsightPrimary: overrides.hindsightPrimary } : {}),
      ...(overrides.hindsightTimeoutMs !== undefined ? { hindsightTimeoutMs: overrides.hindsightTimeoutMs } : {}),
      ...(overrides.dbPath ? { dedicatedStore: { agent, dbPath: overrides.dbPath } } : {}),
    },
  };
}

function makeMemoryAdapter(rows: MemoryEntry[]): MemoryAdapter {
  return {
    async store() {},
    async recall(_query, opts) {
      return rows.slice(0, opts?.topK ?? 5);
    },
  };
}

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Hindsight-primary recall and automatic retain (#764)", () => {
  test("parses memory.hindsightPrimary in loadRoomConfig", () => {
    const baseYaml = `
identity:
  name: alpha
  label: Alpha
provider:
  type: claude
  model: sonnet
policy:
  allowedRoots: []
  readOnlyRoots: []
  allowedTools: []
session:
  defaultMode: auto
boot:
  gene: GENE.md
  sessionContext:
    - SOUL.md
`;
    const enabled = loadRoomConfig(`${baseYaml}
memory:
  hindsightBank: anima-alpha
  hindsightPrimary: true
`);
    expect(enabled.memory?.hindsightPrimary).toBe(true);

    const disabled = loadRoomConfig(`${baseYaml}
memory:
  hindsightBank: anima-alpha
  hindsightPrimary: false
`);
    expect(disabled.memory?.hindsightPrimary).toBe(false);
  });

  test("[SC-1] Hindsight comes first and deduplicates by content on all three recall paths when opted in", async () => {
    const dir = makeTempDir("anima-hp-sc1-");
    const configPath = writeHindsightConfig(dir);

    // 1. Per-turn recall path (HybridMemoryAdapter extra-first & withHindsight)
    const localRows: MemoryEntry[] = [
      { id: "l1", namespace: "alpha", content: "Shared decision about deploy", type: "fact", timestamp: "2026-12-10T00:00:00Z" },
      { id: "l2", namespace: "alpha", content: "Local-only fallback detail", type: "fact", timestamp: "2026-12-10T00:00:00Z" },
      { id: "l3", namespace: "alpha", content: "Third local detail", type: "fact", timestamp: "2026-12-10T00:00:00Z" },
    ];
    const hindsightRows: MemoryEntry[] = [
      { id: "h1", namespace: "alpha", content: "Hindsight primary insight", type: "fact", timestamp: "2026-12-11T00:00:00Z" },
      { id: "h2", namespace: "alpha", content: "  SHARED DECISION ABOUT DEPLOY  ", type: "fact", timestamp: "2026-12-11T00:00:00Z" },
    ];
    const perTurn = new HybridMemoryAdapter(makeMemoryAdapter(localRows), makeMemoryAdapter(hindsightRows), {
      mode: "extra-first",
    });
    const perTurnResults = await perTurn.recall("deploy", { topK: 3 });
    expect(perTurnResults.map((r) => r.content)).toEqual([
      "Hindsight primary insight",
      "  SHARED DECISION ABOUT DEPLOY  ",
      "Local-only fallback detail",
    ]);

    // 2. Explicit recall tool (anima_recall) + 3. Direct recall (AnimaContinuityService.directRecall)
    const dbPath = join(dir, "dedicated.db");
    const rawStore = new DedicatedEpisodicStore({ dbPath, agentName: "alpha" });
    cleanups.push(() => rawStore.close());
    await rawStore.remember({ content: "Shared decision about deploy", scope: "fact", tags: [], confidence: 0.9, source: "local" });
    await rawStore.remember({ content: "Local deploy checklist", scope: "fact", tags: [], confidence: 0.9, source: "local" });
    rawStore.close();

    const fetchFn = (async (url: string | URL | Request) => {
      expect(String(url)).toContain("/v1/default/banks/anima-alpha/memories/recall");
      return new Response(
        JSON.stringify({
          results: [
            { id: "hs-1", text: "Hindsight deploy note", mentioned_at: "2026-12-11T00:00:00Z" },
            { id: "hs-2", text: "shared decision about deploy", mentioned_at: "2026-12-11T00:00:00Z" },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    const store = await createAgentMemoryStore(
      makeRoomConfig({ agent: "alpha", dbPath, hindsightBank: "anima-alpha", hindsightPrimary: true }),
      dir,
      {
        configPath,
        statePath: join(dir, "retain-state.json"),
        fetchFn,
        log: (level, msg, fields) => logs.push({ level, msg, fields }),
      },
    );
    expect(store).toBeDefined();
    cleanups.push(() => (store as unknown as DedicatedEpisodicStore).close());

    // Path 2: explicit anima_recall tool
    const toolOut = await executeTool(
      { id: "tc-1", name: "anima_recall", arguments: JSON.stringify({ query: "deploy", top_k: 3 }) },
      { policy: null, memoryStore: store, agentName: "alpha" },
    );
    const parsedTool = JSON.parse(toolOut) as Array<{ content: string }>;
    expect(parsedTool.map((r) => r.content)).toEqual([
      "Hindsight deploy note",
      "shared decision about deploy",
      "Local deploy checklist",
    ]);

    // Path 3: direct recall via AnimaContinuityService + storeDirectRecall
    const grantStore = new ProjectionGrantStore(join(dir, "grants.db"));
    cleanups.push(() => grantStore.close());
    const service = new AnimaContinuityService({
      identity: "alpha",
      grantStore,
      idGenerator: () => "grant-1",
      compileProjection: async () => ({
        stateHash: "state-1",
        compiledAt: "2026-12-11T00:00:00Z",
        content: "core",
        prompt: "core",
        writeScopes: ["fact"],
        readScopes: ["fact"],
        declaredSubstrateScopes: [],
      }) as never,
      canonicalStateHash: () => "state-1",
      claimCurrentState: () => ({ rollback: () => {} }),
      remember: async () => ({ id: "x", content: "", scope: "fact", tags: [], confidence: 1, source: "", createdAt: "" }),
      recall: async ({ query }, scopes) => store!.recall(query, { scopes: [...scopes] }),
      directRecall: storeDirectRecall(store!, "alpha_memory", 3),
    });
    await service.compile({ identity: "alpha", surfaceId: "cli", message: "hi" });
    const direct = await service.directRecall({
      grantId: "grant-1",
      stateHash: "state-1",
      query: "deploy",
    });
    expect(direct.map((r) => r.content)).toEqual([
      "Hindsight deploy note",
      "shared decision about deploy",
      "Local deploy checklist",
    ]);
  });

  test("[SC-2] Hindsight outage or timeout falls back to local store and logs outcome without query, memory, or token", async () => {
    const dir = makeTempDir("anima-hp-sc2-");
    const token = "SECRET-TOKEN-DO-NOT-LOG";
    const secretQuery = "confidential-query-phrase-999";
    const secretMemory = "confidential-memory-body-888";
    const configPath = writeHindsightConfig(dir, token);

    const dbPath = join(dir, "dedicated.db");
    const seed = new DedicatedEpisodicStore({ dbPath, agentName: "alpha" });
    await seed.remember({ content: `${secretMemory} ${secretQuery}`, scope: "fact", tags: [], confidence: 0.9, source: "local" });
    seed.close();

    // Case A: unreachable (network error)
    const errorLogs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    const failingStore = await createAgentMemoryStore(
      makeRoomConfig({ agent: "alpha", dbPath, hindsightBank: "anima-alpha", hindsightPrimary: true, hindsightTimeoutMs: 50 }),
      dir,
      {
        configPath,
        statePath: join(dir, "state-err.json"),
        fetchFn: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch,
        log: (level, msg, fields) => errorLogs.push({ level, msg, fields }),
      },
    );
    cleanups.push(() => (failingStore as unknown as DedicatedEpisodicStore).close());

    const fallbackRows = await failingStore!.recall(secretQuery, { topK: 3 });
    expect(fallbackRows).toHaveLength(1);
    expect(fallbackRows[0]!.content).toContain(secretMemory);
    expect(errorLogs.some((l) => l.msg === "hindsight recall" && l.fields?.outcome === "error")).toBe(true);
    const serializedErrLogs = JSON.stringify(errorLogs);
    expect(serializedErrLogs).not.toContain(secretQuery);
    expect(serializedErrLogs).not.toContain(secretMemory);
    expect(serializedErrLogs).not.toContain(token);

    // Case B: slower than timeout
    const timeoutLogs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    const slowFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }) as unknown as typeof fetch;
    const slowStore = await createAgentMemoryStore(
      makeRoomConfig({ agent: "alpha", dbPath, hindsightBank: "anima-alpha", hindsightPrimary: true, hindsightTimeoutMs: 30 }),
      dir,
      {
        configPath,
        statePath: join(dir, "state-slow.json"),
        fetchFn: slowFetch,
        log: (level, msg, fields) => timeoutLogs.push({ level, msg, fields }),
      },
    );
    cleanups.push(() => (slowStore as unknown as DedicatedEpisodicStore).close());

    const slowRows = await slowStore!.recall(secretQuery, { topK: 3 });
    expect(slowRows).toHaveLength(1);
    expect(slowRows[0]!.content).toContain(secretMemory);
    expect(timeoutLogs.some((l) => l.msg === "hindsight recall" && l.fields?.outcome === "timeout")).toBe(true);
    const serializedTimeoutLogs = JSON.stringify(timeoutLogs);
    expect(serializedTimeoutLogs).not.toContain(secretQuery);
    expect(serializedTimeoutLogs).not.toContain(secretMemory);
    expect(serializedTimeoutLogs).not.toContain(token);
  });

  test("[SC-3] opted-in memory writes retain idempotently once; retain failure keeps local write and can be retried", async () => {
    const dir = makeTempDir("anima-hp-sc3-");
    const token = "TOKEN-RETAIN-764";
    const configPath = writeHindsightConfig(dir, token);
    const dbPath = join(dir, "dedicated.db");
    const statePath = join(dir, "retain-state.json");

    let failMode = false;
    const retainRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      retainRequests.push({ url: String(url), body });
      if (failMode) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ success: true, items_count: 1, async: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    const store = (await createAgentMemoryStore(
      makeRoomConfig({ agent: "alpha", dbPath, hindsightBank: "anima-alpha", hindsightPrimary: true }),
      dir,
      { configPath, statePath, fetchFn, log: (level, msg, fields) => logs.push({ level, msg, fields }) },
    )) as AgentMemoryStore & HindsightPrimaryStoreExtras;
    cleanups.push(() => (store as unknown as DedicatedEpisodicStore).close());

    // Successful retain via anima_remember tool
    const okToolRes = JSON.parse(
      await executeTool(
        { id: "r1", name: "anima_remember", arguments: JSON.stringify({ content: "First durable fact", scope: "fact" }) },
        { policy: null, memoryStore: store, agentName: "alpha" },
      ),
    ) as { id: string };
    expect(retainRequests).toHaveLength(1);
    expect(retainRequests[0]!.url).toContain("/v1/default/banks/anima-alpha/memories");
    const firstItem = (retainRequests[0]!.body.items as Array<Record<string, unknown>>)[0]!;
    expect(firstItem.document_id).toBe(memoryDocumentId(okToolRes.id));
    expect(store.hindsightStateStore.isRetained(okToolRes.id, "anima-alpha")).toBe(true);
    expect(store.hindsightStateStore.listFailures("anima-alpha")).toHaveLength(0);

    // Failed retain: local write still succeeds and failure is recorded for retry
    failMode = true;
    const savedOnOutage = await store.remember({
      content: "Written during Hindsight outage",
      scope: "decision",
      tags: ["ops"],
      confidence: 0.9,
      source: "agent-tool",
    });
    expect(savedOnOutage.id).toBeTruthy();
    expect(store.hindsightStateStore.isRetained(savedOnOutage.id, "anima-alpha")).toBe(false);
    const failures = store.hindsightStateStore.listFailures("anima-alpha");
    expect(failures).toHaveLength(1);
    expect(failures[0]!.id).toBe(savedOnOutage.id);
    expect(failures[0]!.reason).toBe("status-503");

    // Logs never contain memory content or token
    const logText = JSON.stringify(logs);
    expect(logText).not.toContain("First durable fact");
    expect(logText).not.toContain("Written during Hindsight outage");
    expect(logText).not.toContain(token);

    // Retry succeeds after Hindsight recovers and uses the same deterministic document_id
    failMode = false;
    const retryRes = await store.retryFailedRetains();
    expect(retryRes).toEqual({ attempted: 1, succeeded: 1, remaining: 0 });
    expect(store.hindsightStateStore.isRetained(savedOnOutage.id, "anima-alpha")).toBe(true);
    const retriedItem = (retainRequests[retainRequests.length - 1]!.body.items as Array<Record<string, unknown>>)[0]!;
    expect(retriedItem.document_id).toBe(memoryDocumentId(savedOnOutage.id));
  });

  test("[SC-4] backfill is dry-run by default, retains active memories on apply, and second run retains nothing", async () => {
    const dir = makeTempDir("anima-hp-sc4-");
    const configPath = writeHindsightConfig(dir);

    // Test against real AnimaEntityStore and real DedicatedEpisodicStore
    const entityStore = new AnimaEntityStore(join(dir, "entity.db"));
    await entityStore.initialize();
    cleanups.push(() => entityStore.close());
    const e1 = await entityStore.remember({ content: "Entity memory one", scope: "fact", tags: [], confidence: 0.9, source: "test" });
    const e2 = await entityStore.remember({ content: "Entity memory two", scope: "decision", tags: [], confidence: 0.9, source: "test" });

    const retainedDocIds: string[] = [];
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { items?: Array<{ document_id?: string }> };
      if (body.items?.[0]?.document_id) retainedDocIds.push(body.items[0].document_id);
      return new Response(JSON.stringify({ success: true, items_count: 1, async: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const entityState = new HindsightRetainStateStore(join(dir, "entity-state.json"));

    // Dry-run by default: zero HTTP calls
    const dryRun = await backfillHindsightMemories({
      bank: "anima-alpha",
      agent: "alpha",
      store: entityStore,
      stateStore: entityState,
      configPath,
      fetchFn,
    });
    expect(dryRun).toEqual({
      bank: "anima-alpha",
      agent: "alpha",
      scanned: 2,
      alreadyRetained: 0,
      pending: 2,
      retained: 0,
      failed: 0,
      applied: false,
    });
    expect(retainedDocIds).toEqual([]);

    // First apply retains both memories idempotently
    const firstApply = await backfillHindsightMemories({
      bank: "anima-alpha",
      agent: "alpha",
      store: entityStore,
      stateStore: entityState,
      apply: true,
      configPath,
      fetchFn,
    });
    expect(firstApply).toEqual({
      bank: "anima-alpha",
      agent: "alpha",
      scanned: 2,
      alreadyRetained: 0,
      pending: 2,
      retained: 2,
      failed: 0,
      applied: true,
    });
    expect(new Set(retainedDocIds)).toEqual(new Set([memoryDocumentId(e1.id), memoryDocumentId(e2.id)]));

    // Second apply retains nothing and makes zero HTTP calls
    const countAfterFirst = retainedDocIds.length;
    const secondApply = await backfillHindsightMemories({
      bank: "anima-alpha",
      agent: "alpha",
      store: entityStore,
      stateStore: entityState,
      apply: true,
      configPath,
      fetchFn,
    });
    expect(secondApply).toEqual({
      bank: "anima-alpha",
      agent: "alpha",
      scanned: 2,
      alreadyRetained: 2,
      pending: 0,
      retained: 0,
      failed: 0,
      applied: true,
    });
    expect(retainedDocIds.length).toBe(countAfterFirst);

    // DedicatedEpisodicStore active memory collection + backfill
    const dedicated = new DedicatedEpisodicStore({ dbPath: join(dir, "dedicated.db"), agentName: "alpha" });
    cleanups.push(() => dedicated.close());
    const d1 = await dedicated.remember({ content: "Dedicated memory one", scope: "fact", tags: [], confidence: 0.9, source: "test" });
    const d2 = await dedicated.remember({ content: "Deleted memory", scope: "fact", tags: [], confidence: 0.9, source: "test" });
    await dedicated.forget(d2.id);

    const dedicatedState = new HindsightRetainStateStore(join(dir, "dedicated-state.json"));
    const dedicatedApply = await backfillHindsightMemories({
      bank: "anima-alpha",
      agent: "alpha",
      store: dedicated,
      stateStore: dedicatedState,
      apply: true,
      configPath,
      fetchFn,
    });
    expect(dedicatedApply.scanned).toBe(1);
    expect(dedicatedApply.retained).toBe(1);
    expect(retainedDocIds).toContain(memoryDocumentId(d1.id));
    expect(retainedDocIds).not.toContain(memoryDocumentId(d2.id));
  });

  test("[SC-5] bank-to-store sync CLI refuses when pointed at an agent's configured retain target bank", () => {
    const dir = makeTempDir("anima-hp-sc5-");
    const roomsDir = join(dir, "rooms");
    mkdirSync(join(roomsDir, "alpha"), { recursive: true });
    writeFileSync(
      join(roomsDir, "alpha", "config.yaml"),
      [
        "identity:",
        "  name: alpha",
        "  label: Alpha",
        "provider:",
        "  type: claude",
        "  model: sonnet",
        "policy:",
        "  allowedRoots: []",
        "  readOnlyRoots: []",
        "  allowedTools: []",
        "session:",
        "  defaultMode: auto",
        "boot:",
        "  gene: GENE.md",
        "  sessionContext:",
        "    - SOUL.md",
        "memory:",
        "  hindsightBank: anima-alpha",
        "  hindsightPrimary: true",
        "",
      ].join("\n"),
      "utf8",
    );
    const res = Bun.spawnSync(
      [process.execPath, "scripts/hindsight-neuron-sync.ts", "--bank", "anima-alpha", "--agent", "alpha", "--apply"],
      {
        cwd: process.cwd(),
        env: { ...process.env, ANIMA_ROOMS_DIR: roomsDir, HINDSIGHT_API_URL: "http://127.0.0.1:1" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("refusing sync");
  });

  test("[SC-6] agent that has not opted in keeps unchanged recall order and performs no retain on write", async () => {
    const dir = makeTempDir("anima-hp-sc6-");
    const configPath = writeHindsightConfig(dir);
    const dbPath = join(dir, "dedicated.db");

    // 1. withHindsight keeps local-first when hindsightPrimary is omitted or false
    const localRows: MemoryEntry[] = [
      { id: "l1", namespace: "alpha", content: "Local row 1", type: "fact", timestamp: "2026-12-10T00:00:00Z" },
      { id: "l2", namespace: "alpha", content: "Local row 2", type: "fact", timestamp: "2026-12-10T00:00:00Z" },
    ];
    const extraRows: MemoryEntry[] = [
      { id: "h1", namespace: "alpha", content: "Hindsight row 1", type: "fact", timestamp: "2026-12-11T00:00:00Z" },
    ];
    const defaultHybrid = new HybridMemoryAdapter(makeMemoryAdapter(localRows), makeMemoryAdapter(extraRows), {
      extraSlots: 1,
    });
    expect((await defaultHybrid.recall("q", { topK: 2 })).map((r) => r.content)).toEqual([
      "Local row 1",
      "Local row 2",
      "Hindsight row 1",
    ]);

    const wrappedWithoutPrimary = withHindsight(
      makeMemoryAdapter(localRows),
      { hindsightBank: "anima-alpha", hindsightPrimary: false },
      "alpha",
      () => {},
    );
    expect(wrappedWithoutPrimary).toBeInstanceOf(HybridMemoryAdapter);

    // 2. createAgentMemoryStore without hindsightPrimary makes zero Hindsight HTTP calls on recall or remember
    let networkCalls = 0;
    const fetchFn = (async () => {
      networkCalls++;
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const store = await createAgentMemoryStore(
      makeRoomConfig({ agent: "alpha", dbPath, hindsightBank: "anima-alpha", hindsightPrimary: false }),
      dir,
      { configPath, fetchFn },
    );
    expect(store).toBeDefined();
    cleanups.push(() => (store as unknown as DedicatedEpisodicStore).close());

    await store!.remember({ content: "Opted-out memory", scope: "fact", tags: [], confidence: 0.9, source: "test" });
    const recalled = await store!.recall("Opted-out", { topK: 3 });
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.content).toBe("Opted-out memory");
    expect(networkCalls).toBe(0);
    expect((store as unknown as Partial<HindsightPrimaryStoreExtras>).hindsightStateStore).toBeUndefined();
  });

  test("wrapStoreWithHindsightPrimary preserves inner store methods via Proxy", async () => {
    const dir = makeTempDir("anima-hp-proxy-");
    const entity = new AnimaEntityStore(join(dir, "entity.db"));
    await entity.initialize();
    cleanups.push(() => entity.close());

    const wrapped = wrapStoreWithHindsightPrimary(entity, {
      agent: "alpha",
      bank: "anima-alpha",
      configPath: writeHindsightConfig(dir),
      fetchFn: (async () => new Response(JSON.stringify({ success: true, items_count: 1, async: false }), { status: 200 })) as unknown as typeof fetch,
      log: () => {},
    });

    const saved = await wrapped.remember({ content: "Proxy check memory", scope: "fact", tags: [], confidence: 0.8, source: "test" });
    expect(wrapped.getNeuron(saved.id)?.content).toBe("Proxy check memory");
    expect(wrapped.listNeurons(undefined, 10, 0).some((n) => n.id === saved.id)).toBe(true);
  });

  test("scoped recall filters Hindsight rows to requested scopes and preserves scope metadata on retain", async () => {
    const dir = makeTempDir("anima-hp-scope-");
    const configPath = writeHindsightConfig(dir);
    const dbPath = join(dir, "dedicated.db");
    const seed = new DedicatedEpisodicStore({ dbPath, agentName: "alpha" });
    await seed.remember({ content: "Local decision about rollout", scope: "decision", tags: [], confidence: 0.9, source: "local" });
    await seed.remember({ content: "Local fact about rollout", scope: "fact", tags: [], confidence: 0.9, source: "local" });
    seed.close();

    const retainBodies: Array<Record<string, unknown>> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/memories/recall")) {
        return new Response(
          JSON.stringify({
            results: [
              { id: "hs-fact", text: "Unscoped fact about rollout" },
              { id: "hs-dec-meta", text: "Hindsight decision via metadata", metadata: { scope: "decision" } },
              { id: "hs-dec-ctx", text: "Hindsight decision via context", context: "agent memory:decision" },
            ],
          }),
          { status: 200 },
        );
      }
      retainBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ success: true, items_count: 1, async: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const store = await createAgentMemoryStore(
      makeRoomConfig({ agent: "alpha", dbPath, hindsightBank: "anima-alpha", hindsightPrimary: true }),
      dir,
      { configPath, statePath: join(dir, "scope-state.json"), fetchFn, log: () => {} },
    );
    cleanups.push(() => (store as unknown as DedicatedEpisodicStore).close());

    // Scoped recall limited to "decision" must exclude the unscoped "fact" Hindsight row
    const decisions = await store!.recall("rollout", { scopes: ["decision"], topK: 5 });
    expect(decisions.map((r) => r.content)).toEqual([
      "Hindsight decision via metadata",
      "Hindsight decision via context",
      "Local decision about rollout",
    ]);
    expect(decisions.every((r) => r.scope === "decision")).toBe(true);

    // Retain preserves scope in metadata and context
    const saved = await store!.remember({
      content: "Architecture choice",
      scope: "decision",
      tags: ["arch"],
      confidence: 0.9,
      source: "agent-tool",
    });
    expect(retainBodies).toHaveLength(1);
    const retainedItem = (retainBodies[0]!.items as Array<Record<string, unknown>>)[0]!;
    expect(retainedItem.context).toBe("agent memory:decision");
    expect((retainedItem.metadata as Record<string, unknown>).scope).toBe("decision");
    expect((retainedItem.metadata as Record<string, unknown>).memory_id).toBe(saved.id);
  });

  test("backfill skips hindsight-sync, hindsight-sourced, and non-memory neurons in AnimaEntityStore", async () => {
    const dir = makeTempDir("anima-hp-backfill-filter-");
    const configPath = writeHindsightConfig(dir);
    const entityStore = new AnimaEntityStore(join(dir, "entity.db"));
    await entityStore.initialize();
    cleanups.push(() => entityStore.close());

    const activeFact = await entityStore.remember({ content: "Real active memory", scope: "fact", tags: ["keep"], confidence: 0.9, source: "agent-tool" });
    entityStore.addNeuronRecord({
      type: "hindsight-sync",
      scope: "alpha",
      content: "Synced from Hindsight bank",
      tags: ["hindsight"],
      source: 'hindsight-v2:["anima-alpha","hs-99"]',
      confidence: 0.95,
      metadata: { hindsight_id: "hs-99" },
    });
    entityStore.addNeuronRecord({
      type: "fact",
      scope: "fact",
      content: "Legacy hindsight-sourced row",
      tags: [],
      source: "hindsight:legacy-1",
      confidence: 0.9,
      metadata: {},
    });
    entityStore.addNeuron("entity", "Non-memory entity node", { kind: "person" });
    entityStore.addNeuron("scratch", "Scratchpad note", {});

    const retainedDocIds: string[] = [];
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { items?: Array<{ document_id?: string }> };
      if (body.items?.[0]?.document_id) retainedDocIds.push(body.items[0].document_id);
      return new Response(JSON.stringify({ success: true, items_count: 1, async: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const state = new HindsightRetainStateStore(join(dir, "filter-state.json"));
    const report = await backfillHindsightMemories({
      bank: "anima-alpha",
      agent: "alpha",
      store: entityStore,
      stateStore: state,
      apply: true,
      configPath,
      fetchFn,
    });
    expect(report.scanned).toBe(1);
    expect(report.retained).toBe(1);
    expect(retainedDocIds).toEqual([memoryDocumentId(activeFact.id)]);
  });

  test("HindsightRetainStateStore merges concurrent updates across two instances on the same file", () => {
    const dir = makeTempDir("anima-hp-state-merge-");
    const statePath = join(dir, "shared-retain-state.json");

    const liveStore = new HindsightRetainStateStore(statePath);
    const backfillStore = new HindsightRetainStateStore(statePath);

    // Live agent records a failure, then backfill marks a different memory retained
    const failedEntry: AgentMemoryEntry = {
      id: "mem-live-fail",
      content: "Live write during outage",
      scope: "fact",
      tags: [],
      confidence: 0.9,
      source: "agent-tool",
      createdAt: "2026-12-11T00:00:00Z",
    };
    liveStore.recordFailure(failedEntry, "anima-alpha", "status-503");
    backfillStore.markRetained("mem-backfill-1", "anima-alpha");

    // A fresh reader sees BOTH the failure recorded by liveStore and the retained ID from backfillStore
    const reloaded = new HindsightRetainStateStore(statePath);
    expect(reloaded.isRetained("mem-backfill-1", "anima-alpha")).toBe(true);
    const failures = reloaded.listFailures("anima-alpha");
    expect(failures).toHaveLength(1);
    expect(failures[0]!.id).toBe("mem-live-fail");
    expect(failures[0]!.reason).toBe("status-503");
  });

  test("createAgentMemoryStore wraps shared/crossSessionBootstrap AnimaEntityStore when hindsightPrimary is true", async () => {
    const dir = makeTempDir("anima-hp-colony-");
    const configPath = writeHindsightConfig(dir);
    const uniqueAgent = `alpha-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let recallCalls = 0;
    const fetchFn = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/memories/recall")) {
        recallCalls++;
        return new Response(
          JSON.stringify({ results: [{ id: "hs-col-1", text: "Colony Hindsight hit" }] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ success: true, items_count: 1, async: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const store = (await createAgentMemoryStore(
      makeRoomConfig({ agent: uniqueAgent, hindsightBank: `anima-${uniqueAgent}`, hindsightPrimary: true }),
      dir,
      { configPath, statePath: join(dir, "colony-state.json"), fetchFn, log: () => {} },
    )) as (AnimaEntityStore & HindsightPrimaryStoreExtras) | undefined;
    expect(store).toBeDefined();
    cleanups.push(() => {
      store?.close();
      rmSync(join(process.env.HOME ?? tmpdir(), ".anima", "agents", uniqueAgent), { recursive: true, force: true });
    });

    expect(store!.hindsightStateStore).toBeDefined();
    const recalled = await store!.recall("colony", { topK: 2 });
    expect(recallCalls).toBe(1);
    expect(recalled[0]?.content).toBe("Colony Hindsight hit");
  });
});

describe("Hindsight-primary rememberOnce (#1429)", () => {
  const base = { content: "Synthetic summary", scope: "fact" as const, tags: [] as string[], confidence: 0.9, source: "test" };

  function setup(dir: string, ok: { value: boolean }, calls: string[]) {
    const configPath = writeHindsightConfig(dir);
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { items?: Array<{ document_id?: string }> };
      calls.push(body.items?.[0]?.document_id ?? "");
      if (!ok.value) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({ success: true, items_count: 1, async: false }), { status: 200 });
    }) as unknown as typeof fetch;
    const open = async () => {
      const inner = new AnimaEntityStore(join(dir, "entity.db"));
      await inner.initialize();
      cleanups.push(() => inner.close());
      return wrapStoreWithHindsightPrimary(inner, {
        agent: "alpha",
        bank: "anima-alpha",
        configPath,
        fetchFn,
        statePath: join(dir, "state.json"),
        recallAdapter: makeMemoryAdapter([]),
      });
    };
    return open;
  }

  test("first write retains once and replay after confirmed retain sends nothing", async () => {
    const dir = makeTempDir("anima-hp-once1-");
    const calls: string[] = [];
    const open = setup(dir, { value: true }, calls);
    const store = await open();
    const first = await store.rememberOnce!("tag:a", base);
    expect(first.wrote).toBe(true);
    expect(calls).toEqual([memoryDocumentId(first.entry.id)]);
    const again = await store.rememberOnce!("tag:a", base);
    expect(again.wrote).toBe(false);
    expect(again.entry.id).toBe(first.entry.id);
    expect(calls.length).toBe(1);
  });

  test("failed retain is retried on reopen and replay with the same document key", async () => {
    const dir = makeTempDir("anima-hp-once2-");
    const calls: string[] = [];
    const ok = { value: false };
    const open = setup(dir, ok, calls);
    const store = await open();
    const first = await store.rememberOnce!("tag:b", base);
    expect(first.wrote).toBe(true);
    expect(store.hindsightStateStore.listFailures("anima-alpha").length).toBe(1);
    ok.value = true;
    const reopened = await open();
    const again = await reopened.rememberOnce!("tag:b", base);
    expect(again.wrote).toBe(false);
    expect(again.entry.id).toBe(first.entry.id);
    expect(calls).toEqual([memoryDocumentId(first.entry.id), memoryDocumentId(first.entry.id)]);
    expect(reopened.hindsightStateStore.isRetained(first.entry.id, "anima-alpha")).toBe(true);
  });

  test("refused write makes zero requests", async () => {
    const dir = makeTempDir("anima-hp-once3-");
    const calls: string[] = [];
    const open = setup(dir, { value: true }, calls);
    const store = await open();
    const res = await store.rememberOnce!("tag:c", { ...base, content: "[auto] assistant: noise" });
    expect(res.refused).toBe(true);
    expect(calls.length).toBe(0);
  });

  test("concurrent duplicates keep one local record and one document key", async () => {
    const dir = makeTempDir("anima-hp-once4-");
    const calls: string[] = [];
    const open = setup(dir, { value: true }, calls);
    const store = await open();
    const results = await Promise.all([store.rememberOnce!("tag:d", base), store.rememberOnce!("tag:d", base)]);
    expect(results.filter((r) => r.wrote).length).toBe(1);
    expect(results[0]!.entry.id).toBe(results[1]!.entry.id);
    expect(new Set(calls)).toEqual(new Set([memoryDocumentId(results[0]!.entry.id)]));
  });

  test("is not exposed when the inner store lacks rememberOnce, and opted-out stores stay local", async () => {
    const dir = makeTempDir("anima-hp-once5-");
    const inner: AgentMemoryStore = {
      async initialize() {},
      async remember(e: any) { return { ...e, id: "x", createdAt: "2026-12-10T00:00:00Z" }; },
      async recall() { return []; },
    } as unknown as AgentMemoryStore;
    const wrapped = wrapStoreWithHindsightPrimary(inner, {
      agent: "alpha", bank: "b", recallAdapter: makeMemoryAdapter([]), statePath: join(dir, "s.json"),
    });
    expect(wrapped.rememberOnce).toBeUndefined();

    const entity = new AnimaEntityStore(join(dir, "plain.db"));
    await entity.initialize();
    cleanups.push(() => entity.close());
    const res = await entity.rememberOnce!("tag:e", base);
    expect(res.wrote).toBe(true);
  });
});
