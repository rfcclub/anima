import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DedicatedEpisodicStore } from "../../src/memory/dedicated-episodic-store";
import type { AgentMemoryEntry } from "../../src/memory/contract";
import { MemoryWriteError } from "../../src/memory/errors";

let testDir: string;
let dbPath: string;
let store: DedicatedEpisodicStore;

function makeEntry(
  overrides: Partial<Omit<AgentMemoryEntry, "id" | "createdAt">> = {},
): Omit<AgentMemoryEntry, "id" | "createdAt"> {
  return {
    content: "test observation",
    scope: "observation",
    tags: [],
    confidence: 0.8,
    source: "fixture-agent",
    ...overrides,
  };
}

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "dedicated-episodic-test-"));
  dbPath = join(testDir, "episodic.db");
  store = new DedicatedEpisodicStore({ dbPath, agentName: "fixture-agent" });
});

afterEach(() => {
  try {
    store.close();
  } catch {
    // already closed by the test
  }
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
});

describe("DedicatedEpisodicStore round trip", () => {
  test("remember then recall returns the entry from the dedicated database only", async () => {
    const written = await store.remember(
      makeEntry({ content: "the lighthouse keeper counts gulls", tags: ["gulls"] }),
    );

    expect(written.id).toBeTruthy();
    expect(existsSync(dbPath)).toBe(true);

    const recalled = await store.recall("lighthouse");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.content).toBe("the lighthouse keeper counts gulls");
    expect(recalled[0]!.tags).toEqual(["gulls"]);
    expect(recalled[0]!.source).toBe("fixture-agent");
  });

  test("recall never reads a per-agent memory.db fallback", async () => {
    // A stale per-agent store holding a matching neuron must not be consulted.
    const legacyDir = join(testDir, ".anima", "agents", "fixture-agent");
    mkdirSync(legacyDir, { recursive: true });
    const legacyDb = new Database(join(legacyDir, "memory.db"));
    legacyDb.exec(`
      CREATE TABLE neurons (
        id TEXT PRIMARY KEY,
        type TEXT,
        scope TEXT,
        content TEXT NOT NULL,
        tags TEXT,
        source TEXT,
        confidence REAL,
        created_at TEXT,
        updated_at TEXT
      )
    `);
    legacyDb
      .prepare("INSERT INTO neurons (id, content) VALUES (?, ?)")
      .run("legacy-1", "the lighthouse keeper counts gulls");
    legacyDb.close();

    await store.remember(makeEntry({ content: "only this one is dedicated" }));

    const recalled = await store.recall("lighthouse");
    expect(recalled).toHaveLength(0);

    const rows = new Database(dbPath)
      .prepare("SELECT COUNT(*) as c FROM memories")
      .get() as { c: number };
    expect(rows.c).toBe(1);
  });

  test("bootstrap returns active rows by confidence", async () => {
    await store.remember(makeEntry({ content: "low confidence", confidence: 0.2 }));
    await store.remember(makeEntry({ content: "high confidence", confidence: 0.95 }));

    const entries = await store.bootstrap({ maxEntries: 10 });
    expect(entries.map((entry) => entry.content)).toEqual([
      "high confidence",
      "low confidence",
    ]);
  });

  test("recent() applies scope and window before the limit", async () => {
    for (let i = 0; i < 30; i++) {
      await store.remember(
        makeEntry({
          content: `high-confidence observation ${i}`,
          scope: "observation",
          confidence: 0.99,
          createdAt: "2026-01-02T00:00:00.000Z",
        } as Partial<Omit<AgentMemoryEntry, "id" | "createdAt">>),
      );
    }
    await store.remember(
      makeEntry({ content: "the fresh decision", scope: "decision", confidence: 0.1 }),
    );
    await store.remember(
      makeEntry({ content: "the stale decision", scope: "decision", confidence: 0.1 }),
    );
    new Database(dbPath)
      .prepare("UPDATE memories SET created_at = ? WHERE content = ?")
      .run("2020-01-01T00:00:00.000Z", "the stale decision");

    const entries = await store.recent({
      scopes: ["decision"],
      since: "2026-01-01T00:00:00.000Z",
      limit: 5,
    });
    expect(entries.map((entry) => entry.content)).toEqual(["the fresh decision"]);
  });

  test("scoped recall fills topK even when other scopes rank higher", async () => {
    // Higher-confidence rows of another scope must not eat the page.
    for (let i = 0; i < 20; i++) {
      await store.remember(
        makeEntry({ content: `harbor fact ${i}`, scope: "fact", confidence: 0.99 }),
      );
    }
    for (let i = 0; i < 3; i++) {
      await store.remember(
        makeEntry({ content: `harbor impression ${i}`, scope: "observation", confidence: 0.1 }),
      );
    }

    const recalled = await store.recall("harbor", { scopes: ["observation"], topK: 3 });
    expect(recalled).toHaveLength(3);
    expect(recalled.every((entry) => entry.scope === "observation")).toBe(true);
  });

  test("recall honours an offset past topK rows of filtered results", async () => {
    for (let i = 0; i < 30; i++) {
      await store.remember(
        makeEntry({ content: `harbor fact ${i}`, scope: "fact", confidence: 0.9 }),
      );
    }
    for (let i = 0; i < 5; i++) {
      await store.remember(
        makeEntry({ content: `harbor impression ${i}`, scope: "observation", confidence: 0.2 }),
      );
    }

    const first = await store.recall("harbor", { scopes: ["observation"], topK: 2, offset: 0 });
    const later = await store.recall("harbor", { scopes: ["observation"], topK: 2, offset: 3 });
    expect(first).toHaveLength(2);
    expect(later).toHaveLength(2);
    const seen = new Set([...first, ...later].map((entry) => entry.id));
    expect(seen.size).toBe(4);
  });

  test("minConfidence filters in the query so paging stays full", async () => {
    for (let i = 0; i < 20; i++) {
      await store.remember(
        makeEntry({ content: `harbor noise ${i}`, confidence: 0.05 }),
      );
    }
    for (let i = 0; i < 3; i++) {
      await store.remember(
        makeEntry({ content: `harbor signal ${i}`, confidence: 0.9 }),
      );
    }

    const recalled = await store.recall("harbor", { minConfidence: 0.5, topK: 3 });
    expect(recalled).toHaveLength(3);
    expect(recalled.every((entry) => entry.confidence >= 0.5)).toBe(true);
  });

  test("forget soft-deletes so recall and bootstrap stop returning the entry", async () => {
    const written = await store.remember(makeEntry({ content: "temporary note" }));
    await store.forget(written.id);

    expect(await store.recall("temporary")).toHaveLength(0);
    expect(await store.bootstrap()).toHaveLength(0);
  });
});

describe("DedicatedEpisodicStore write failures", () => {
  test("reports a failed write as MemoryWriteError instead of redirecting it", async () => {
    store.close();

    await expect(store.remember(makeEntry({ content: "must not vanish" }))).rejects.toThrow(
      MemoryWriteError,
    );
  });
});

describe("DedicatedEpisodicStore shared-database writes", () => {
  test("waits out a concurrent writer instead of surfacing SQLITE_BUSY", async () => {
    // An external harness holds the write lock briefly while the store writes.
    const holder = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures", "brief-writer-lock.ts"),
        dbPath,
        "300",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    // Wait until the other process really holds the lock.
    const reader = holder.stdout.getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value).trim()).toBe("locked");

      const written = await store.remember(
        makeEntry({ content: "written while another process held the lock" }),
      );
      expect(written.id).toBeTruthy();
    } finally {
      reader.releaseLock();
    }

    expect(await holder.exited).toBe(0);
    expect(store.contentExists("written while another process held the lock")).toBe(true);
  }, 10000);
});

describe("DedicatedEpisodicStore recall mode", () => {
  test("reports keyword-only when the backend has no embeddings table", () => {
    expect(store.hasEmbeddings).toBe(false);
    expect(store.recallMode).toBe("keyword-only");
  });

  test("reports the mode recall actually uses, even when an embeddings table exists", () => {
    const other = new DedicatedEpisodicStore({
      dbPath: join(testDir, "with-embeddings.db"),
      agentName: "fixture-agent",
    });
    try {
      const db = new Database(join(testDir, "with-embeddings.db"));
      db.exec("CREATE TABLE embeddings (neuron_id INTEGER, embedding BLOB)");
      db.close();

      const reloaded = new DedicatedEpisodicStore({
        dbPath: join(testDir, "with-embeddings.db"),
        agentName: "fixture-agent",
      });
      expect(reloaded.hasEmbeddings).toBe(true);
      // recall() only runs keyword search, so an empty embeddings table must
      // not be reported as semantic recall.
      expect(reloaded.recallMode).toBe("keyword-only");
      expect(reloaded.stats().recall_mode).toBe("keyword-only");
      expect(reloaded.diagnose().recall_mode).toBe("keyword-only");
      reloaded.close();
    } finally {
      other.close();
    }
  });
});

describe("DedicatedEpisodicStore.findByTag", () => {
  test("finds a previously written entry carrying the exact tag", async () => {
    const written = await store.remember(
      makeEntry({ content: "tagged entry", tags: ["idem:abc-123"] }),
    );

    const found = await store.findByTag("idem:abc-123");
    expect(found?.id).toBe(written.id);
    expect(found?.content).toBe("tagged entry");
  });

  test("does not match a tag that is only a substring", async () => {
    await store.remember(makeEntry({ content: "other entry", tags: ["idem:abc-123-extra"] }));

    await expect(store.findByTag("idem:abc-123")).resolves.toBeUndefined();
  });

  test("returns undefined when nothing carries the tag", async () => {
    await expect(store.findByTag("idem:missing")).resolves.toBeUndefined();
  });
});

describe("DedicatedEpisodicStore tool surface", () => {
  test("stats and diagnose report the dedicated database", async () => {
    await store.remember(makeEntry({ content: "one", confidence: 0.1 }));
    await store.remember(makeEntry({ content: "two", scope: "fact", confidence: 0.9 }));

    const stats = store.stats();
    expect(stats.total_neurons).toBe(2);
    expect(stats.db_path).toBe(dbPath);
    expect(stats.recall_mode).toBe("keyword-only");

    const diagnose = store.diagnose();
    expect(diagnose.total_entries).toBe(2);
    expect(diagnose.low_confidence_count).toBe(1);
    expect(diagnose.recall_mode).toBe("keyword-only");
  });

  test("contentExists backs idempotent migration", async () => {
    await store.remember(makeEntry({ content: "already here" }));

    expect(store.contentExists("already here")).toBe(true);
    expect(store.contentExists("not here")).toBe(false);
  });
});

describe("DedicatedEpisodicStore agent-tool surface", () => {
  test("getNeuron / updateNeuron rewrite a memory in the dedicated database", async () => {
    const written = await store.remember(makeEntry({ content: "draft note", confidence: 0.4 }));

    const neuron = store.getNeuron(written.id);
    expect(neuron?.id).toBe(written.id);
    expect(neuron?.content).toBe("draft note");

    store.updateNeuron(written.id, "final note", undefined, 0.9);

    const updated = store.getNeuron(written.id);
    expect(updated?.content).toBe("final note");
    expect(await store.recall("final")).toHaveLength(1);
    expect(store.getNeuron("999999")).toBeNull();
  });

  test("listAll pages through the dedicated memories", async () => {
    await store.remember(makeEntry({ content: "first" }));
    await store.remember(makeEntry({ content: "second" }));

    const all = store.listAll() as Array<{ id: string; content: string; scope: string }>;
    expect(all).toHaveLength(2);
    expect(all.map((row) => row.content).sort()).toEqual(["first", "second"]);

    const factsOnly = store.listAll("fact") as unknown[];
    expect(factsOnly).toHaveLength(0);
    const limited = store.listAll(undefined, 1, 0) as unknown[];
    expect(limited).toHaveLength(1);
  });

  test("addSynapse / getSynapses / invalidateBySource work on the dedicated graph", async () => {
    const a = await store.remember(makeEntry({ content: "node a", source: "pulse" }));
    const b = await store.remember(makeEntry({ content: "node b" }));

    const synapseId = store.addSynapse(a.id, b.id, "relates_to", 0.7);
    expect(synapseId).toBeTruthy();

    const synapses = store.getSynapses(a.id);
    expect(synapses).toHaveLength(1);
    expect(synapses[0]!.targetId).toBe(b.id);
    expect(synapses[0]!.type).toBe("relates_to");

    expect(store.dryRunInvalidateBySource("pulse")).toEqual([a.id]);
    expect(store.invalidateBySource("pulse")).toBe(1);
    expect((store.getNeuron(a.id) as { confidence: number }).confidence).toBe(0);
  });

  test("scratchpad round-trips in the dedicated database", () => {
    store.scratchpadSet("todo", "write the migration");
    expect(store.scratchpadGet("todo").value).toBe("write the migration");
    expect(store.scratchpadDelete("todo")).toBe(1);
    expect(store.scratchpadGet("todo").value).toBeNull();
  });
});

describe("DedicatedEpisodicStore preserves what it stores", () => {
  test("remember persists the exact content and never acknowledges more than it stored", async () => {
    const content = "x".repeat(2017);
    const written = await store.remember(makeEntry({ content }));

    const row = new Database(dbPath, { readonly: true })
      .prepare("SELECT content FROM memories WHERE id = ?")
      .get(Number(written.id)) as { content: string } | null;
    expect(row?.content).toBe(content);
    expect(written.content).toBe(content);
    expect((await store.recall("xxx"))[0]!.content).toBe(content);
  });

  test("remember round-trips every scope name exactly", async () => {
    const scopes = [
      "private",
      "scent",
      "identity",
      "episode",
      "project",
      "growth_ring",
      "canopy",
      "narrative",
      "scar",
      "heartwood",
      "behavior",
    ] as const;
    for (const scope of scopes) {
      const written = await store.remember(
        makeEntry({ scope, content: `scope marker ${scope}` }),
      );
      expect(written.scope).toBe(scope);
      // Recall by the scope's unique token; the marker words are shared.
      const recalled = await store.recall(scope, { topK: 50 });
      expect(recalled.find((entry) => entry.content === `scope marker ${scope}`)?.scope).toBe(
        scope,
      );
    }
  });

  test("insertRecord keeps the exact scope the migration hands it", () => {
    // The migration copies neurons through insertRecord; a lossy scope there
    // would silently reshape a migrated memory.
    const id = store.insertRecord({
      memoryType: "behavior",
      content: "kept behind the curtain",
      source: "pulse-cycle",
      tags: ["private-note"],
      confidence: 0.9,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-02T00:00:00.000Z",
      scope: "private",
    });

    const row = new Database(dbPath, { readonly: true })
      .prepare("SELECT content, scope, source, tags, confidence, created_at, updated_at FROM memories WHERE id = ?")
      .get(id) as {
        content: string;
        scope: string | null;
        source: string;
        tags: string;
        confidence: number;
        created_at: string;
        updated_at: string;
      };
    expect(row.scope).toBe("private");
    expect(row.content).toBe("kept behind the curtain");
    expect(row.source).toBe("pulse-cycle");
    expect(JSON.parse(row.tags)).toEqual(["private-note"]);
    expect(row.confidence).toBe(0.9);
    expect(row.created_at).toBe("2026-11-01T00:00:00.000Z");
    expect(row.updated_at).toBe("2026-11-02T00:00:00.000Z");

    const entries = store.exportAll().neurons as Array<Record<string, unknown>>;
    const migrated = entries.find((entry) => entry.content === "kept behind the curtain")!;
    expect(migrated.scope).toBe("private");
  });

  test("legacy rows are filtered by the scope they are reported with", async () => {
    // Rows written before the scope column existed carry only a memory type.
    // A scoped query must select exactly the rows whose reported scope is the
    // requested one: a legacy `behavior` row reports scope `behavior`, so a
    // `private` query must neither return it nor report it as `private`.
    const db = new Database(dbPath);
    const insertLegacy = db.prepare(
      `INSERT INTO memories (memory_type, content, confidence, tags, source, abstraction_level, created_at, updated_at)
       VALUES (?, ?, 0.8, '[]', 'legacy', 'direct', ?, ?)`,
    );
    insertLegacy.run(
      "behavior",
      "legacy behavior marker",
      "2026-10-01T00:00:00.000Z",
      "2026-10-01T00:00:00.000Z",
    );
    insertLegacy.run(
      "reflection",
      "legacy reflection marker",
      "2026-10-01T00:00:00.000Z",
      "2026-10-01T00:00:00.000Z",
    );
    db.close();

    const priv = await store.recall("legacy", { scopes: ["private"], topK: 10 });
    expect(priv.map((entry) => entry.content)).toEqual([]);

    const behavior = await store.recall("legacy", { scopes: ["behavior"], topK: 10 });
    expect(behavior.map((entry) => entry.content)).toEqual(["legacy behavior marker"]);
    expect(behavior[0]!.scope).toBe("behavior");

    // A legacy reflection reports scope `observation`, so it must be found by
    // an `observation` query — and not by an `episode` one.
    const observation = await store.recall("legacy", { scopes: ["observation"], topK: 10 });
    expect(observation.map((entry) => entry.content)).toEqual(["legacy reflection marker"]);
    const episode = await store.recall("legacy", { scopes: ["episode"], topK: 10 });
    expect(episode.map((entry) => entry.content)).toEqual([]);

    // listAll must agree with recall.
    const listed = store.listAll("behavior") as Array<{ content: string; scope: string }>;
    expect(listed.map((row) => row.content)).toEqual(["legacy behavior marker"]);
    expect(listed[0]!.scope).toBe("behavior");
    const listedPrivate = store.listAll("private") as Array<{ content: string }>;
    expect(listedPrivate).toEqual([]);
    const listedObservation = store.listAll("observation", 10) as Array<{ content: string }>;
    expect(listedObservation.map((row) => row.content)).toEqual(["legacy reflection marker"]);
  });

  test("forget leaves no active row and content dedupe ignores inactive rows", async () => {
    const written = await store.remember(makeEntry({ content: "forgotten fact" }));
    await store.forget(written.id);

    expect(store.contentExists("forgotten fact")).toBe(false);
    expect(store.findIdByContent("forgotten fact")).toBeUndefined();
    expect(store.findInactiveIdByContent("forgotten fact")).toBe(Number(written.id));
  });
});

describe("DedicatedEpisodicStore parent provenance", () => {
  test("a correction keeps both exact parent ids across a reopen and recall", async () => {
    const parentA = await store.remember(
      makeEntry({ content: "synthetic alpha record", scope: "fact" }),
    );
    const parentB = await store.remember(
      makeEntry({ content: "synthetic bravo record", scope: "fact" }),
    );
    const child = await store.remember(
      makeEntry({
        content: "synthetic child correction",
        scope: "observation",
        parentIds: [parentA.id, parentB.id],
      }),
    );
    expect(child.parentIds).toEqual([parentA.id, parentB.id]);

    store.close();
    store = new DedicatedEpisodicStore({ dbPath, agentName: "fixture-agent" });

    const recalled = await store.recall("correction");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.parentIds).toEqual([parentA.id, parentB.id]);

    // A row written without parents reports none, not an invented list.
    const parents = await store.recall("alpha bravo", { topK: 10 });
    expect(parents).toHaveLength(2);
    for (const parent of parents) expect(parent.parentIds ?? []).toEqual([]);
  });

  test("listAll keeps parent ids", async () => {
    const parentA = await store.remember(makeEntry({ content: "synthetic list root" }));
    await store.remember(
      makeEntry({ content: "synthetic list child", parentIds: [parentA.id] }),
    );
    const rows = store.listAll() as Array<{ content: string; parentIds?: string[] }>;
    expect(rows.find((r) => r.content === "synthetic list child")!.parentIds).toEqual([
      parentA.id,
    ]);
    expect(rows.find((r) => r.content === "synthetic list root")!.parentIds ?? []).toEqual([]);
  });

  test("rememberOnce persists parents and a duplicate replay returns them", async () => {
    const parentA = await store.remember(makeEntry({ content: "synthetic delta root" }));
    const parentB = await store.remember(makeEntry({ content: "synthetic echo root" }));

    const first = await store.rememberOnce(
      "idem:child-once",
      makeEntry({
        content: "synthetic foxtrot child",
        parentIds: [parentA.id, parentB.id],
      }),
    );
    expect(first.wrote).toBe(true);
    expect(first.entry.parentIds).toEqual([parentA.id, parentB.id]);

    const replay = await store.rememberOnce(
      "idem:child-once",
      makeEntry({
        content: "synthetic foxtrot child",
        parentIds: [parentA.id, parentB.id],
      }),
    );
    expect(replay.wrote).toBe(false);
    expect(replay.entry.id).toBe(first.entry.id);
    expect(replay.entry.parentIds).toEqual([parentA.id, parentB.id]);

    const recalled = await store.recall("foxtrot");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.parentIds).toEqual([parentA.id, parentB.id]);
  });

  test("a pre-column database gains the column and reads legacy rows as having no parents", async () => {
    const legacyPath = join(testDir, "legacy-episodic.db");
    const legacy = new Database(legacyPath);
    legacy.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_type TEXT NOT NULL,
        content TEXT NOT NULL,
        confidence REAL NOT NULL,
        tags TEXT,
        source TEXT,
        abstraction_level TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        deactivated_at TEXT
      )
    `);
    legacy
      .prepare(
        `INSERT INTO memories (memory_type, content, confidence, tags, source, abstraction_level, created_at, updated_at)
         VALUES ('fact', 'legacy row without parents', 0.8, '[]', 'legacy', 'direct', ?, ?)`,
      )
      .run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    legacy.close();

    const upgraded = new DedicatedEpisodicStore({ dbPath: legacyPath, agentName: "fixture-agent" });
    try {
      const columns = new Database(legacyPath, { readonly: true })
        .prepare("SELECT name FROM pragma_table_info('memories')")
        .all() as Array<{ name: string }>;
      expect(columns.some((column) => column.name === "parent_ids")).toBe(true);

      const legacyRows = await upgraded.recall("legacy row without parents");
      expect(legacyRows).toHaveLength(1);
      expect(legacyRows[0]!.parentIds ?? []).toEqual([]);

      const parentA = await upgraded.remember(makeEntry({ content: "upgraded golf parent" }));
      const parentB = await upgraded.remember(makeEntry({ content: "upgraded hotel parent" }));
      await upgraded.remember(
        makeEntry({
          content: "upgraded india child",
          parentIds: [parentA.id, parentB.id],
        }),
      );

      const recalled = await upgraded.recall("india");
      expect(recalled).toHaveLength(1);
      expect(recalled[0]!.parentIds).toEqual([parentA.id, parentB.id]);
    } finally {
      upgraded.close();
    }
  });

  test("export and import carry parent ids without remapping them", async () => {
    const parentA = await store.remember(makeEntry({ content: "export juliet parent" }));
    const parentB = await store.remember(makeEntry({ content: "export kilo parent" }));
    const child = await store.remember(
      makeEntry({
        content: "export lima child",
        parentIds: [parentA.id, parentB.id],
      }),
    );

    const dump = store.exportAll();
    const exported = (dump.neurons as Array<Record<string, unknown>>).find(
      (entry) => entry.content === "export lima child",
    )!;
    expect(exported.parentIds).toEqual([parentA.id, parentB.id]);

    const targetPath = join(testDir, "import-target.db");
    const target = new DedicatedEpisodicStore({ dbPath: targetPath, agentName: "fixture-agent" });
    try {
      const result = target.importAll(dump.neurons, dump.synapses, true);
      expect(result.errors).toEqual([]);
      expect(result.imported).toBe(3);

      const recalled = await target.recall("lima");
      expect(recalled).toHaveLength(1);
      // The ids are preserved exactly as supplied, even though this store's
      // own rows may number differently.
      expect(recalled[0]!.parentIds).toEqual([parentA.id, parentB.id]);
      expect(recalled[0]!.id).toBe(child.id);
    } finally {
      target.close();
    }
  });

  test("native store control: AnimaEntityStore still retains parent ids", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    const nativePath = join(testDir, "native.db");
    const native = new AnimaEntityStore(nativePath);
    await native.initialize();
    try {
      const parentA = await native.remember(makeEntry({ content: "native mike parent" }));
      const parentB = await native.remember(makeEntry({ content: "native november parent" }));
      const child = await native.remember(
        makeEntry({
          content: "native oscar child",
          parentIds: [parentA.id, parentB.id],
        }),
      );
      expect(child.parentIds).toEqual([parentA.id, parentB.id]);

      native.close();
      const reopened = new AnimaEntityStore(nativePath);
      await reopened.initialize();
      try {
        const recalled = await reopened.recall("oscar");
        expect(recalled).toHaveLength(1);
        expect(recalled[0]!.parentIds).toEqual([parentA.id, parentB.id]);
      } finally {
        reopened.close();
      }
    } finally {
      try {
        native.close();
      } catch {
        // already closed above
      }
    }
  });
});
