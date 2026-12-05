import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DedicatedEpisodicStore } from "../../src/memory/dedicated-episodic-store";
import { createDedicatedHindsightSink } from "../../src/memory/hindsight-dedicated-sink";
import { syncHindsightBank } from "../../src/memory/hindsight-neuron-sync";
import { migrateAgentMemory } from "../../scripts/migrate-agent-memory";

let testDir: string;
let dbPath: string;

// The backend owns this table; keep its column and CHECK constraints in this fixture.
function createStrictBackend(path: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_type TEXT NOT NULL CHECK(memory_type IN ('fact','preference','behavior','skill','relationship','task','learning','reflection','decision','correction')),
    content TEXT NOT NULL,
    source_transcript_ids JSON,
    abstraction_level TEXT DEFAULT 'direct' CHECK(abstraction_level IN ('direct','summarized','condensed')),
    confidence REAL DEFAULT 1.0,
    tags JSON,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME,
    is_active INTEGER DEFAULT 1
  )`);
  db.close();
}

function makeStore(): DedicatedEpisodicStore {
  return new DedicatedEpisodicStore({ dbPath, agentName: "fixture-agent" });
}

function addRow(source: string, content: string): number {
  const db = new Database(dbPath);
  try {
    return Number(db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', ?, ?)").run(content, source).lastInsertRowid);
  } finally {
    db.close();
  }
}

const fakeFetch = (items: unknown[]): typeof fetch => (async () =>
  new Response(JSON.stringify({ items, total: items.length }))) as typeof fetch;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "dedicated-schema-"));
  dbPath = join(testDir, "episodic.db");
  createStrictBackend(dbPath);
});

afterEach(() => rmSync(testDir, { recursive: true, force: true }));

describe("dedicated backend compatibility", () => {
  test("strict backend accepts a migrated record", () => {
    const store = makeStore();
    try {
      let id = 0;
      expect(() => { id = store.insertRecord({ memoryType: "reflection", content: "sample", source: "fixture", tags: ["migrated"], confidence: 0.8, createdAt: "2026-01-01" }); }).not.toThrow();
      expect(store.getNeuron(String(id))?.metadata.abstraction).toBe("direct");
    } finally { store.close(); }
  });

  test("strict backend accepts a migration and its replay", () => {
    const sourcePath = join(testDir, "source.db");
    const source = new Database(sourcePath);
    source.exec("CREATE TABLE neurons (id TEXT PRIMARY KEY, type TEXT, scope TEXT, content TEXT NOT NULL)");
    source.exec("INSERT INTO neurons VALUES ('n1', 'reflection', 'observation', 'sample')");
    source.close();
    const run = (now: string) => migrateAgentMemory({ from: sourcePath, to: dbPath, agent: "fixture-agent", apply: true, now });
    let inserted = -1;
    expect(() => { inserted = run("2026-01-01T00:00:00Z").inserted; }).not.toThrow();
    expect(inserted).toBe(1);
    expect(run("2026-01-02T00:00:00Z").inserted).toBe(0);
    const db = new Database(dbPath, { readonly: true });
    try { expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" }); }
    finally { db.close(); }
  });

  test("strict backend accepts supported abstraction and rejects unsupported updates atomically", () => {
    const store = makeStore();
    try {
      const id = String(addRow("fixture", "before"));
      store.updateNeuron(id, "valid", { abstraction: "summarized" });
      expect(store.getNeuron(id)?.metadata.abstraction).toBe("summarized");
      expect(() => store.updateNeuron(id, "must-not-write", { abstraction: "migrated" })).toThrow("unsupported abstraction level");
      expect(store.getNeuron(id)?.content).toBe("valid");
    } finally { store.close(); }
  });

  test("bank-qualified lookup recognizes the selected bank and old unqualified keys", () => {
    const store = makeStore();
    try {
      const selected = addRow("hindsight:bank-one:f1", "one");
      addRow("hindsight:bank-two:f2", "other");
      const legacy = addRow("hindsight:f3", "legacy");
      const sink = createDedicatedHindsightSink(store);
      const existing = sink.existing("bank-one");
      expect(existing.get("f1")).toBe(String(selected));
      expect(existing.has("f2")).toBe(false);
      expect(existing.get("f3")).toBe(String(legacy));
    } finally { store.close(); }
  });

  test("bank-qualified lookup helper supports both sink types and prefers qualified keys", async () => {
    const sync = await import("../../src/memory/hindsight-neuron-sync");
    expect(typeof sync.hindsightSourcesForBank).toBe("function");
    const sources = new Map([["hindsight:f1", "legacy"], ["hindsight:bank-one:f1", "qualified"], ["hindsight:bank-two:f2", "other"]]);
    const selected = sync.hindsightSourcesForBank(sources, "bank-one");
    expect(selected.get("f1")).toBe("qualified");
    expect(selected.has("f2")).toBe(false);
  });

  test("bank-qualified record already in the dedicated backend is not inserted twice", async () => {
    const store = makeStore();
    try {
      const id = addRow("hindsight:bank-one:f1", "already present");
      const sink = createDedicatedHindsightSink(store);
      expect(sink.existing("bank-one").get("f1")).toBe(String(id));
      const report = await syncHindsightBank({ bank: "bank-one", agent: "fixture-agent", apiUrl: "http://fixture.invalid", sink, apply: true, fetchFn: fakeFetch([{ id: "f1", text: "already present" }]) });
      expect(report.created).toBe(0);
      expect(store.sourceIndex("hindsight:").size).toBe(1);
    } finally { store.close(); }
  });

  test("bank-qualified sync keeps the same fact id distinct between banks", async () => {
    const store = makeStore();
    try {
      const sink = createDedicatedHindsightSink(store);
      const run = (bank: string, text: string) => syncHindsightBank({ bank, agent: "fixture-agent", apiUrl: "http://fixture.invalid", sink, apply: true, fetchFn: fakeFetch([{ id: "f1", text }]) });
      const secondId = addRow("hindsight:bank-two:f1", "second");
      expect(sink.existing("bank-two").get("f1")).toBe(String(secondId));
      expect((await run("bank-one", "first")).created).toBe(1);
      expect(sink.idByHindsightId().has("f1")).toBe(true);
      expect((await run("bank-two", "second")).created).toBe(0);
      expect((await run("bank-one", "first")).created).toBe(0);
      expect([...store.sourceIndex("hindsight:").keys()].sort()).toEqual(["hindsight:bank-one:f1", "hindsight:bank-two:f1"]);
    } finally { store.close(); }
  });
});
