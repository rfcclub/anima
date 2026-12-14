import { describe, expect, test } from "bun:test";
import { executeTool } from "../src/tools/executor";
import { AnimaEntityStore } from "../src/memory/anima-entity-store";
import { guardMemoryStore } from "../src/memory/scoped-store";
import type { AgentMemoryEntry, AgentMemoryStore, BootstrapOptions, RecallOptions } from "../src/memory/contract";

const call = (name: string, args: unknown, memoryStore?: AgentMemoryStore) =>
  executeTool({ id: "fixture", name, arguments: JSON.stringify(args) }, { policy: null, memoryStore });

/** A raw store shaped like `agent.memoryStore`, as the CLI `talk` path hands it over. */
function rawStore() {
  const written: Array<Omit<AgentMemoryEntry, "id" | "createdAt">> = [];
  const recalled: Array<RecallOptions | undefined> = [];
  const store: AgentMemoryStore = {
    async remember(entry) {
      written.push(entry);
      return { ...entry, id: `id-${written.length}`, createdAt: new Date().toISOString() };
    },
    async recall(_query: string, options?: RecallOptions) {
      recalled.push(options);
      return [{ id: "e1", content: "leaked", scope: "fact", tags: [], confidence: 0.9, source: "test", createdAt: new Date().toISOString() }];
    },
    async bootstrap(_options?: BootstrapOptions) { return []; },
    async forget() {},
  };
  return { store, written, recalled };
}

describe("agent-write boundary applies without a cartridge", () => {
  test("anima_remember refuses a locked scope handed a raw store (CLI talk)", async () => {
    const { store, written } = rawStore();
    const result = JSON.parse(await call("anima_remember", { content: "x", scope: "identity" }, store));
    expect(result.status).toBe("error");
    expect(written).toHaveLength(0);
  });

  test("an explicit null scope defaults to fact, as an omitted one does", async () => {
    const { store, written } = rawStore();
    const result = JSON.parse(await call("anima_remember", { content: "x", scope: null }, store));
    expect(result.status).toBeUndefined();
    expect(written).toHaveLength(1);
    expect(written[0]?.scope).toBe("fact");
  });

  test("anima_remember refuses an unknown scope value", async () => {
    const { store, written } = rawStore();
    const result = JSON.parse(await call("anima_remember", { content: "x", scope: "Identity" }, store));
    expect(result.status).toBe("error");
    expect(written).toHaveLength(0);
  });

  test("an already-guarded store keeps its cartridge policy", async () => {
    const { store } = rawStore();
    const guarded = guardMemoryStore(store, { name: "programming", memory: { writeScopes: ["scar"] } })!;
    const result = JSON.parse(await call("anima_remember", { content: "x", scope: "preference" }, guarded));
    expect(result.status).toBe("error");
    expect(result.message).toContain("programming");
  });
});

describe("a no-cartridge entity agent keeps its capabilities", () => {
  test("stats and scratchpad still work through the session guard", async () => {
    const entity = new AnimaEntityStore(":memory:");
    await entity.initialize();
    try {
      const guarded = guardMemoryStore(entity as unknown as AgentMemoryStore, undefined)!;
      expect(guarded).toBe(entity as unknown as AgentMemoryStore);
      const stats = JSON.parse(await call("anima_stats", {}, guarded));
      expect(stats.total_neurons).toBe(0);
      expect(JSON.parse(await call("anima_scratchpad_write", { key: "k", value: "v" }, guarded)).status).toBe("ok");
      expect(JSON.parse(await call("anima_scratchpad_read", { key: "k" }, guarded)).value).toBe("v");
    } finally {
      entity.close();
    }
  });
});

describe("anima_recall scope filtering", () => {
  test("an invalid scope filter is rejected instead of widening the query", async () => {
    const { store, recalled } = rawStore();
    const result = JSON.parse(await call("anima_recall", { query: "deploy", scopes: ["Nope"] }, store));
    expect(result.status).toBe("error");
    expect(recalled).toHaveLength(0);
  });

  test("an explicit empty scope list returns nothing and does not query", async () => {
    const { store, recalled } = rawStore();
    expect(JSON.parse(await call("anima_recall", { query: "deploy", scopes: [] }, store))).toEqual([]);
    expect(recalled).toHaveLength(0);
  });

  test("an explicitly null scope filter is treated as omitted", async () => {
    const { store, recalled } = rawStore();
    JSON.parse(await call("anima_recall", { query: "deploy", scopes: null }, store));
    expect(recalled).toHaveLength(1);
    expect(recalled[0]?.scopes).toBeUndefined();
  });

  test("an omitted scope filter queries without scopes", async () => {
    const { store, recalled } = rawStore();
    JSON.parse(await call("anima_recall", { query: "deploy" }, store));
    expect(recalled).toHaveLength(1);
    expect(recalled[0]?.scopes).toBeUndefined();
  });
});
