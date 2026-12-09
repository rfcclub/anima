import { test, expect, describe, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MappedFilesystemAdapter } from "../../src/substrate/mapped-filesystem-adapter";
import { DefaultSubstrateViewLayer } from "../../src/substrate/default-view-layer";
import type {
  AgentMemoryEntry,
  AgentMemoryStore,
  BootstrapOptions,
  MemoryScope,
  RecallOptions,
} from "../../src/memory/contract";

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function entry(
  id: string,
  scope: MemoryScope,
  createdAt: string,
  content = `record ${id}`,
  source = "dream-sweep",
): AgentMemoryEntry {
  return { id, scope, createdAt, content, source, tags: [], confidence: 0.8 };
}

/** Minimal in-test store: only bootstrap/recent are used by the memory source. */
function fakeStore(entries: AgentMemoryEntry[]): AgentMemoryStore {
  const sorted = [...entries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    async remember(e) {
      throw new Error("not used");
    },
    async recall(_query: string, _options?: RecallOptions) {
      return [];
    },
    async bootstrap(options?: BootstrapOptions) {
      return sorted.slice(0, options?.maxEntries ?? 10);
    },
    async forget(_id: string) {},
  };
}

function memoryMap(root: string, source: Record<string, unknown>): string {
  return JSON.stringify({
    version: 1,
    agent_id: "test-agent",
    substrate_type: "test",
    root,
    required_scopes: ["identity_core", "current_state"],
    scopes: {
      identity_core: {
        description: "Identity",
        required: true,
        sources: [{ type: "paths", paths: ["soul.md"], trust: "high", weight: 1 }],
      },
      current_state: {
        description: "Recent learning",
        required: true,
        sources: [{ type: "paths", paths: ["state.md"], trust: "medium", weight: 0.8 }],
      },
      recent_learning: {
        description: "What the agent learned recently",
        required: false,
        sources: [{ type: "memory", trust: "medium", weight: 0.6, ...source }],
      },
    },
  });
}

describe("memory substrate source", () => {
  let tmp: string | undefined;

  function root(): string {
    tmp = mkdtempSync(join(tmpdir(), "substrate-memory-"));
    writeFileSync(join(tmp, "soul.md"), "# Identity\nI am Test.");
    writeFileSync(join(tmp, "state.md"), "# State\nWorking.");
    return tmp;
  }

  afterEach(async () => {
    if (tmp) await Bun.spawn(["rm", "-rf", tmp]).exited;
    tmp = undefined;
  });

  test("includes the most recent matching records, newest first, within the cap", async () => {
    const store = fakeStore([
      entry("a", "decision", daysAgo(1)),
      entry("b", "fact", daysAgo(2)),
      entry("c", "decision", daysAgo(3)),
      entry("d", "episode", daysAgo(4)),
    ]);
    const adapter = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["decision", "fact"], max_age_days: 30, limit: 2 }),
      { mapPath: "unused", memoryStore: store },
    );

    const results = await adapter.retrieve({ scopes: ["recent_learning"] });
    expect(results.length).toBe(1);
    expect(results[0].status).toBe("ok");
    const lines = results[0].content.split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("record a");
    expect(lines[1]).toContain("record b");
    expect(results[0].content).not.toContain("record d");
  });

  test("the same map compiles identically twice on an unchanged store", async () => {
    const store = fakeStore([
      entry("a", "decision", daysAgo(1)),
      entry("b", "decision", daysAgo(1)),
      entry("c", "fact", daysAgo(2)),
    ]);
    const map = memoryMap(root(), { kinds: ["decision", "fact"], limit: 3 });
    const first = await new MappedFilesystemAdapter(map, { mapPath: "unused", memoryStore: store }).retrieve({
      scopes: ["recent_learning"],
    });
    const second = await new MappedFilesystemAdapter(map, { mapPath: "unused", memoryStore: store }).retrieve({
      scopes: ["recent_learning"],
    });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  test("excludes records older than max_age_days", async () => {
    const store = fakeStore([
      entry("fresh", "decision", daysAgo(3)),
      entry("stale", "decision", daysAgo(90)),
    ]);
    const adapter = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["decision"], max_age_days: 30 }),
      { mapPath: "unused", memoryStore: store },
    );
    const results = await adapter.retrieve({ scopes: ["recent_learning"] });
    expect(results[0].content).toContain("record fresh");
    expect(results[0].content).not.toContain("record stale");
  });

  test("filters by record kind", async () => {
    const store = fakeStore([
      entry("decision-1", "decision", daysAgo(1)),
      entry("observation-1", "observation", daysAgo(2)),
      entry("episode-1", "episode", daysAgo(3)),
    ]);
    const adapter = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["episode"], max_age_days: 30, limit: 10 }),
      { mapPath: "unused", memoryStore: store },
    );
    const results = await adapter.retrieve({ scopes: ["recent_learning"] });
    expect(results[0].content).toContain("record episode-1");
    expect(results[0].content).not.toContain("decision-1");
    expect(results[0].content).not.toContain("observation-1");
  });

  test("character budget bounds the rendered source", async () => {
    const store = fakeStore([
      entry("long-1", "decision", daysAgo(1), "x".repeat(400)),
      entry("long-2", "decision", daysAgo(2), "y".repeat(400)),
    ]);
    const adapter = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["decision"], limit: 10, max_chars: 200 }),
      { mapPath: "unused", memoryStore: store },
    );
    const results = await adapter.retrieve({ scopes: ["recent_learning"] });
    expect(results[0].content.length).toBeLessThanOrEqual(200);
  });

  test("records keep provenance: id, kind and date", async () => {
    const created = daysAgo(5);
    const store = fakeStore([entry("prov-1", "decision", created, "keep provenance")]);
    const adapter = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["decision"] }),
      { mapPath: "unused", memoryStore: store },
    );
    const results = await adapter.retrieve({ scopes: ["recent_learning"] });
    expect(results[0].content).toContain("prov-1");
    expect(results[0].content).toContain("decision");
    expect(results[0].content).toContain(created);
    expect(results[0].memoryProvenance?.[0]).toEqual({
      id: "prov-1",
      kind: "decision",
      date: created,
    });
  });

  test("evidence_required keeps only records carrying a source reference", async () => {
    const store = fakeStore([
      entry("with-source", "decision", daysAgo(1), "sourced", "dream-sweep"),
      entry("without-source", "decision", daysAgo(2), "unsourced", ""),
    ]);
    const adapter = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["decision"], evidence_required: true }),
      { mapPath: "unused", memoryStore: store },
    );
    const results = await adapter.retrieve({ scopes: ["recent_learning"] });
    expect(results[0].content).toContain("sourced");
    expect(results[0].content).not.toContain("unsourced");
  });

  test("a missing store resolves to no content with a warning, never an error", async () => {
    const adapter = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["decision"] }),
      { mapPath: "unused" },
    );
    const results = await adapter.retrieve({ scopes: ["recent_learning"] });
    expect(results.length).toBe(1);
    expect(results[0].status).toBe("empty");
    expect(results[0].content).toBe("");
  });

  test("a throwing store still yields an otherwise normal view", async () => {
    const failing: AgentMemoryStore = {
      async remember() {
        throw new Error("not used");
      },
      async recall() {
        throw new Error("locked");
      },
      async bootstrap() {
        throw new Error("locked");
      },
      async forget() {},
    };
    const mapRoot = root();
    const adapter = new MappedFilesystemAdapter(
      memoryMap(mapRoot, { kinds: ["decision"] }),
      { mapPath: "unused", memoryStore: failing },
    );

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      const view = await new DefaultSubstrateViewLayer().buildView({
        adapter,
        agentDefaults: { agentId: "test-agent", defaultScopes: ["recent_learning"] },
        cartridgePolicies: [],
      });
      expect(view.results.some((r) => r.content.includes("I am Test."))).toBe(true);
      expect(view.scopesCovered).toContain("identity_core");
      expect(view.scopesEmpty).toContain("recent_learning");
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings.some((w) => w.includes("recent_learning"))).toBe(true);
  });

  test("validateMap accepts type memory and rejects unknown fields", () => {
    const accepted = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["decision", "fact"], max_age_days: 30, limit: 12 }),
      { mapPath: "unused" },
    );
    expect(accepted.validateMap().valid).toBe(true);

    const unknownField = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["decision"], limit: 12, query: "select *" }),
      { mapPath: "unused" },
    );
    const unknownResult = unknownField.validateMap();
    expect(unknownResult.valid).toBe(false);
    expect(unknownResult.diagnostics.some((d) => d.code === "unknown_source_field")).toBe(true);

    const badLimit = new MappedFilesystemAdapter(
      memoryMap(root(), { kinds: ["decision"], limit: 0 }),
      { mapPath: "unused" },
    );
    const badLimitResult = badLimit.validateMap();
    expect(badLimitResult.valid).toBe(false);
    expect(badLimitResult.diagnostics.some((d) => d.code === "invalid_limit")).toBe(true);

    const acceptedSource = accepted.listScopes().find((s) => s.name === "recent_learning");
    expect(acceptedSource?.sources[0].type).toBe("memory");
  });

  test("file-only maps keep working unchanged alongside a memory source type", async () => {
    const mapRoot = root();
    const adapter = new MappedFilesystemAdapter(
      memoryMap(mapRoot, { kinds: ["decision"] }),
      { mapPath: "unused" },
    );
    const results = await adapter.retrieve({ scopes: ["identity_core", "current_state"] });
    expect(results.map((r) => r.relativePath).sort()).toEqual(["soul.md", "state.md"]);
    expect(results.every((r) => r.status === "ok")).toBe(true);
  });
});

describe("memory substrate source against the real store interface", () => {
  let tmp: string | undefined;

  afterEach(async () => {
    if (tmp) await Bun.spawn(["rm", "-rf", tmp]).exited;
    tmp = undefined;
  });

  test("reads recent records from AnimaEntityStore, newest first", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    tmp = mkdtempSync(join(tmpdir(), "substrate-memory-real-"));
    writeFileSync(join(tmp, "soul.md"), "# Identity\nI am Test.");
    writeFileSync(join(tmp, "state.md"), "# State\nWorking.");

    const store = new AnimaEntityStore(join(tmp, "memory.db"));
    await store.initialize();
    store.addNeuronRecord({
      type: "decision",
      scope: "decision",
      content: "older decision",
      tags: [],
      source: "dream-sweep",
      confidence: 0.8,
      metadata: {},
      createdAt: daysAgo(10),
    });
    store.addNeuronRecord({
      type: "decision",
      scope: "decision",
      content: "newer decision",
      tags: [],
      source: "dream-sweep",
      confidence: 0.8,
      metadata: {},
      createdAt: daysAgo(1),
    });

    try {
      const adapter = new MappedFilesystemAdapter(
        memoryMap(tmp, { kinds: ["decision"], max_age_days: 30, limit: 2 }),
        { mapPath: "unused", memoryStore: store },
      );
      const results = await adapter.retrieve({ scopes: ["recent_learning"] });
      expect(results.length).toBe(1);
      expect(results[0].status).toBe("ok");
      const lines = results[0].content.split("\n");
      expect(lines[0]).toContain("newer decision");
      expect(lines[1]).toContain("older decision");
    } finally {
      store.close();
    }
  });
});
