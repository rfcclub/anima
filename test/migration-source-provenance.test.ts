import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateAgentMemory } from "../scripts/migrate-agent-memory";
import { DedicatedEpisodicStore } from "../src/memory/dedicated-episodic-store";
import { createDedicatedHindsightSink } from "../src/memory/hindsight-dedicated-sink";
import { syncHindsightBank } from "../src/memory/hindsight-neuron-sync";

let dir: string;
let from: string;
let to: string;

const sourceKey = "hindsight:sample-bank:12345678-1234-4123-8123-123456789abc";
const versionedSourceKey = `hindsight-v2:${JSON.stringify(["sample-bank", "12345678-1234-4123-8123-123456789abc"])}`;

function makeDatabases(source: string | null, destination: string | null): void {
  const sourceDb = new Database(from);
  sourceDb.exec("CREATE TABLE neurons (id TEXT PRIMARY KEY, type TEXT, content TEXT NOT NULL, source TEXT)");
  sourceDb.prepare("INSERT INTO neurons VALUES ('n1', 'fact', 'synthetic content', ?)").run(source);
  sourceDb.close();
  const destDb = new Database(to);
  destDb.exec(`CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_type TEXT NOT NULL CHECK(memory_type IN ('fact','preference','behavior','skill','relationship','task','learning','reflection','decision','correction')),
    content TEXT NOT NULL,
    source_transcript_ids JSON,
    abstraction_level TEXT DEFAULT 'direct' CHECK(abstraction_level IN ('direct','summarized','condensed')),
    confidence REAL DEFAULT 1.0,
    tags JSON,
    source TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME,
    is_active INTEGER DEFAULT 1
  )`);
  destDb.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'synthetic content', ?)").run(destination);
  destDb.close();
}

function rows(): Array<{ content: string; source: string | null }> {
  const db = new Database(to, { readonly: true });
  try { return db.query("SELECT content, source FROM memories ORDER BY id").all() as Array<{ content: string; source: string | null }>; }
  finally { db.close(); }
}

function addUpdateTrigger(): void {
  const db = new Database(to);
  db.exec(`CREATE TRIGGER trg_memories_updated AFTER UPDATE ON memories
    BEGIN UPDATE memories SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id; END`);
  db.close();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "provenance-test-"));
  from = join(dir, "source.db");
  to = join(dir, "destination.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("migration duplicate source provenance", () => {
  test("preserves updated_at and the update trigger when backfilling provenance", () => {
    makeDatabases(sourceKey, null);
    let db = new Database(to);
    db.exec("UPDATE memories SET updated_at = '2001-02-03 04:05:06' WHERE id = 1");
    db.close();
    addUpdateTrigger();
    db = new Database(to, { readonly: true });
    const beforeTrigger = db.query("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_memories_updated'").get();
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true });
    expect(result.sourcesBackfilled).toBe(1);
    db = new Database(to);
    expect(db.query("SELECT source, updated_at FROM memories WHERE id = 1").get()).toEqual({ source: sourceKey, updated_at: "2001-02-03 04:05:06" });
    expect(db.query("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_memories_updated'").get()).toEqual(beforeTrigger);
    db.exec("UPDATE memories SET content = 'new content' WHERE id = 1");
    expect((db.query("SELECT updated_at FROM memories WHERE id = 1").get() as { updated_at: string }).updated_at).not.toBe("2001-02-03 04:05:06");
    db.close();
  });

  test.each([false, true])("preserves recall and bootstrap order when backfill occurs at the retirement fence: %s", async (atFence) => {
    makeDatabases(atFence ? null : sourceKey, null);
    const db = new Database(to);
    db.exec("UPDATE memories SET updated_at = '2001-02-03 04:05:06' WHERE id = 1");
    db.exec("INSERT INTO memories (memory_type, content, updated_at) VALUES ('fact', 'synthetic newer content', '2012-03-04 05:06:07')");
    db.close();
    addUpdateTrigger();
    const readOrder = async () => {
      const store = new DedicatedEpisodicStore({ dbPath: to, agentName: "fixture" });
      try {
        return {
          recall: (await store.recall("synthetic")).map((entry) => entry.content),
          bootstrap: (await store.bootstrap()).map((entry) => entry.content),
        };
      } finally { store.close(); }
    };
    const before = await readOrder();
    expect(before).toEqual({ recall: ["synthetic newer content", "synthetic content"], bootstrap: ["synthetic newer content", "synthetic content"] });
    const result = migrateAgentMemory({
      from, to, apply: true, retire: atFence,
      beforeVerify: atFence ? () => {
        const sourceDb = new Database(from);
        sourceDb.prepare("UPDATE neurons SET source = ? WHERE id = 'n1'").run(sourceKey);
        sourceDb.close();
      } : undefined,
    });
    expect(result.retireRefused).toBeUndefined();
    expect(result.sourcesBackfilled).toBe(1);
    expect(await readOrder()).toEqual(before);
    const check = new Database(to, { readonly: true });
    expect(check.query("SELECT updated_at FROM memories ORDER BY id").all()).toEqual([
      { updated_at: "2001-02-03 04:05:06" }, { updated_at: "2012-03-04 05:06:07" },
    ]);
    check.close();
  });

  test.each([sourceKey, versionedSourceKey])("reports a source mapped to another row and refuses to retire it: %s", (sourceKey) => {
    makeDatabases(sourceKey, null);
    let db = new Database(to);
    db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'newer content', ?)").run(sourceKey);
    db.close();
    const dry = migrateAgentMemory({ from, to });
    expect(dry.destinationSourcesChecked).toBe(false);
    expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "newer content", source: sourceKey }]);
    const applied = migrateAgentMemory({ from, to, apply: true, retire: true });
    expect(applied.destinationSourcesChecked).toBe(true);
    expect(applied.sourcesBackfilled).toBe(0);
    expect(applied.sourceConflicts).toBe(1);
    expect(applied.retireRefused).toMatch(/provenance.*conflict/i);
    expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "newer content", source: sourceKey }]);
    db = new Database(from, { readonly: true });
    expect(db.query("SELECT count(*) AS n FROM neurons").get()).toEqual({ n: 1 });
    db.close();
  });

  test.each([sourceKey, versionedSourceKey])("refuses a provenance collision discovered at the final retirement fence: %s", (sourceKey) => {
    makeDatabases(null, null);
    const db = new Database(to);
    db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'newer content', ?)").run(sourceKey);
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true, retire: true, beforeVerify: () => {
      const sourceDb = new Database(from);
      sourceDb.prepare("UPDATE neurons SET source = ? WHERE id = 'n1'").run(sourceKey);
      sourceDb.close();
    } });
    expect(result.retireRefused).toMatch(/provenance.*conflict/i);
    expect(result.sourcesBackfilled).toBe(0);
    expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "newer content", source: sourceKey }]);
  });

  test.each([sourceKey, versionedSourceKey])("does not choose a provenance owner when source rows share a key with different content: %s", (sourceKey) => {
    makeDatabases(sourceKey, null);
    let db = new Database(from);
    db.prepare("INSERT INTO neurons VALUES ('n2', 'fact', 'different content', ?)").run(sourceKey);
    db.close();
    db = new Database(to);
    db.exec("INSERT INTO memories (memory_type, content) VALUES ('fact', 'different content')");
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true, retire: true });
    expect(result.applied).toBe(false);
    expect(result.applyRefused).toMatch(/provenance.*conflict/i);
    expect(result.sourceConflicts).toBeGreaterThan(0);
    expect(result.retireRefused).toMatch(/provenance.*conflict/i);
    expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "different content", source: null }]);
    db = new Database(from, { readonly: true });
    expect(db.query("SELECT count(*) AS n FROM neurons").get()).toEqual({ n: 2 });
    db.close();
  });

  test.each([sourceKey, versionedSourceKey])("does not insert a new row under a source key already owned by different content: %s", (sourceKey) => {
    makeDatabases(sourceKey, null);
    let db = new Database(from);
    db.exec("UPDATE neurons SET content = 'new source content' WHERE id = 'n1'");
    db.close();
    db = new Database(to);
    db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'different destination content', ?)").run(sourceKey);
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true, retire: true });
    expect(result.sourceConflicts).toBeGreaterThan(0);
    expect(result.retireRefused).toBeDefined();
    expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "different destination content", source: sourceKey }]);
  });

  test.each([[sourceKey, versionedSourceKey], [versionedSourceKey, sourceKey]])(
    "refuses the same Hindsight fact mapped across legacy and versioned keys: %s / %s", (incoming, existing) => {
      makeDatabases(incoming, null);
      const db = new Database(to);
      db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'other content', ?)").run(existing);
      db.close();
      const result = migrateAgentMemory({ from, to, apply: true, retire: true });
      expect(result.sourceConflicts).toBeGreaterThan(0);
      expect(result.retireRefused).toMatch(/provenance.*conflict/i);
      expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "other content", source: existing }]);
    },
  );

  test("refuses two source rows that encode the same fact with different key versions", () => {
    makeDatabases(sourceKey, null);
    const db = new Database(from);
    db.prepare("INSERT INTO neurons VALUES ('n2', 'fact', 'different content', ?)").run(versionedSourceKey);
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true, retire: true });
    expect(result.applied).toBe(false);
    expect(result.applyRefused).toMatch(/provenance.*conflict/i);
    expect(rows()).toEqual([{ content: "synthetic content", source: null }]);
  });

  test("treats equivalent key versions already on the same row as unchanged", () => {
    makeDatabases(sourceKey, versionedSourceKey);
    const result = migrateAgentMemory({ from, to, apply: true });
    expect(result.sourceConflicts).toBe(0);
    expect(result.sourcesBackfilled).toBe(0);
    expect(rows()).toEqual([{ content: "synthetic content", source: versionedSourceKey }]);
  });

  test("refuses an unqualified legacy key when a versioned key already owns that fact", () => {
    makeDatabases("hindsight:12345678-1234-4123-8123-123456789abc", null);
    const db = new Database(to);
    db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'other content', ?)").run(versionedSourceKey);
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true, retire: true });
    expect(result.sourceConflicts).toBeGreaterThan(0);
    expect(result.retireRefused).toBeDefined();
    expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "other content", source: versionedSourceKey }]);
  });

  test("does not conflate qualified keys for different banks", () => {
    makeDatabases(sourceKey, null);
    const otherBank = `hindsight-v2:${JSON.stringify(["another-bank", "12345678-1234-4123-8123-123456789abc"])}`;
    const db = new Database(to);
    db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'other content', ?)").run(otherBank);
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true });
    expect(result.sourceConflicts).toBe(0);
    expect(result.sourcesBackfilled).toBe(1);
    expect(rows()).toEqual([{ content: "synthetic content", source: sourceKey }, { content: "other content", source: otherBank }]);
  });

  test("refuses a new row when another row owns an equivalent key version", () => {
    makeDatabases(versionedSourceKey, null);
    let db = new Database(from);
    db.exec("UPDATE neurons SET content = 'new source content' WHERE id = 'n1'");
    db.close();
    db = new Database(to);
    db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'other content', ?)").run(sourceKey);
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true, retire: true });
    expect(result.sourceConflicts).toBeGreaterThan(0);
    expect(result.retireRefused).toBeDefined();
    expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "other content", source: sourceKey }]);
  });

  test("refuses an equivalent-key collision discovered at the retirement fence", () => {
    makeDatabases(null, null);
    const db = new Database(to);
    db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'other content', ?)").run(versionedSourceKey);
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true, retire: true, beforeVerify: () => {
      const sourceDb = new Database(from);
      sourceDb.prepare("UPDATE neurons SET source = ? WHERE id = 'n1'").run(sourceKey);
      sourceDb.close();
    } });
    expect(result.retireRefused).toMatch(/provenance.*conflict/i);
    expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "other content", source: versionedSourceKey }]);
  });

  test("rolls back when another trigger installs an equivalent key on another row", () => {
    makeDatabases(sourceKey, null);
    let db = new Database(to);
    db.exec("INSERT INTO memories (memory_type, content) VALUES ('fact', 'other')");
    db.exec(`CREATE TRIGGER competing_source AFTER UPDATE OF source ON memories WHEN NEW.id = 1 BEGIN UPDATE memories SET source = '${versionedSourceKey}' WHERE id = 2; END`);
    db.close();
    expect(() => migrateAgentMemory({ from, to, apply: true })).toThrow(/source/i);
    expect(rows()).toEqual([{ content: "synthetic content", source: null }, { content: "other", source: null }]);
  });

  test("rolls back the trigger and row if a source backfill fails", () => {
    makeDatabases(sourceKey, null);
    addUpdateTrigger();
    let db = new Database(to);
    db.exec("CREATE TRIGGER reject_source BEFORE UPDATE OF source ON memories BEGIN SELECT RAISE(ABORT, 'synthetic refusal'); END");
    db.close();
    expect(() => migrateAgentMemory({ from, to, apply: true })).toThrow("synthetic refusal");
    db = new Database(to);
    expect(db.query("SELECT source FROM memories WHERE id = 1").get()).toEqual({ source: null });
    expect(db.query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN ('trg_memories_updated', 'reject_source')").get()).toEqual({ n: 2 });
    db.close();
  });

  test("refuses an unrecognized timestamp trigger without changing its definition or the row", () => {
    makeDatabases(sourceKey, null);
    let db = new Database(to);
    db.exec("CREATE TRIGGER trg_memories_updated AFTER UPDATE ON memories BEGIN UPDATE memories SET updated_at = 'unexpected' WHERE id = NEW.id; END");
    const before = db.query("SELECT sql FROM sqlite_master WHERE name = 'trg_memories_updated'").get();
    db.close();
    expect(() => migrateAgentMemory({ from, to, apply: true })).toThrow(/trigger/i);
    db = new Database(to);
    expect(db.query("SELECT source FROM memories WHERE id = 1").get()).toEqual({ source: null });
    expect(db.query("SELECT sql FROM sqlite_master WHERE name = 'trg_memories_updated'").get()).toEqual(before);
    db.close();
  });

  test("refuses a backfill when another trigger changes the timestamp", () => {
    makeDatabases(sourceKey, null);
    let db = new Database(to);
    db.exec("UPDATE memories SET updated_at = '2001-02-03 04:05:06' WHERE id = 1");
    db.exec("CREATE TRIGGER another_trigger AFTER UPDATE OF source ON memories BEGIN UPDATE memories SET updated_at = 'changed' WHERE id = NEW.id; END");
    db.close();
    expect(() => migrateAgentMemory({ from, to, apply: true })).toThrow(/timestamp/i);
    db = new Database(to);
    expect(db.query("SELECT source, updated_at FROM memories WHERE id = 1").get()).toEqual({ source: null, updated_at: "2001-02-03 04:05:06" });
    db.close();
  });

  test.each([sourceKey, versionedSourceKey])("rolls back if another trigger creates a competing source mapping: %s", (sourceKey) => {
    makeDatabases(sourceKey, null);
    let db = new Database(to);
    db.exec("INSERT INTO memories (memory_type, content) VALUES ('fact', 'other')");
    db.exec("CREATE TRIGGER competing_source AFTER UPDATE OF source ON memories WHEN NEW.id = 1 BEGIN UPDATE memories SET source = NEW.source WHERE id = 2; END");
    db.close();
    expect(() => migrateAgentMemory({ from, to, apply: true })).toThrow(/source/i);
    db = new Database(to);
    expect(db.query("SELECT source FROM memories ORDER BY id").all()).toEqual([{ source: null }, { source: null }]);
    db.close();
  });

  test("does not impose individual-fact uniqueness on a generic source", () => {
    makeDatabases("manual-notes", null);
    const db = new Database(to);
    db.prepare("INSERT INTO memories (memory_type, content, source) VALUES ('fact', 'other', ?)").run("manual-notes");
    db.close();
    const result = migrateAgentMemory({ from, to, apply: true });
    expect(result.sourceConflicts).toBe(0);
    expect(result.sourcesBackfilled).toBe(1);
    expect(rows()).toEqual([{ content: "synthetic content", source: "manual-notes" }, { content: "other", source: "manual-notes" }]);
  });

  test("reports a single backfill when an update trigger also updates the row", () => {
    makeDatabases(sourceKey, null);
    addUpdateTrigger();

    const first = migrateAgentMemory({ from, to, apply: true, now: "2026-01-01T00:00:00Z" });
    expect(rows()[0].source).toBe(sourceKey);
    expect(first.sourcesBackfilled).toBe(1);
    const second = migrateAgentMemory({ from, to, apply: true, now: "2026-01-02T00:00:00Z" });
    expect(second.sourcesBackfilled).toBe(0);
  });

  test("dry run is read-only; apply backfills once and makes the source index see the existing row", () => {
    makeDatabases(sourceKey, null);
    const before = readFileSync(to);
    const files = readdirSync(dir).sort();
    const dry = migrateAgentMemory({ from, to, agent: "fixture-agent" });
    expect(rows()).toEqual([{ content: "synthetic content", source: null }]);
    expect(readFileSync(to)).toEqual(before);
    expect(readdirSync(dir).sort()).toEqual(files);
    const applied = migrateAgentMemory({ from, to, apply: true, now: "2026-01-01T00:00:00Z" });
    expect(rows()).toEqual([{ content: "synthetic content", source: sourceKey }]);
    expect(dry.sourcesBackfilled).toBe(0);
    expect(applied.skipped).toBe(1);
    expect(applied.inserted).toBe(0);
    expect(applied.sourcesBackfilled).toBe(1);
    const store = new DedicatedEpisodicStore({ dbPath: to, agentName: "fixture-agent" });
    try { expect(store.sourceIndex("hindsight:").has(sourceKey)).toBe(true); }
    finally { store.close(); }
    const replay = migrateAgentMemory({ from, to, apply: true, now: "2026-01-02T00:00:00Z" });
    expect(replay.sourcesBackfilled).toBe(0);
    expect(rows()).toEqual([{ content: "synthetic content", source: sourceKey }]);
  });

  test("preserves an existing destination source, including an empty string", () => {
    for (const existing of ["existing-source", ""]) {
      const sub = mkdtempSync(join(dir, "case-"));
      from = join(sub, "source.db"); to = join(sub, "destination.db");
      makeDatabases(sourceKey, existing);
      const report = migrateAgentMemory({ from, to, apply: true, now: "2026-01-01T00:00:00Z" });
      expect(rows()[0].source).toBe(existing);
      expect(report.sourcesBackfilled).toBe(0);
    }
  });

  test("a subsequent sync recognizes the backfilled record", async () => {
    makeDatabases("hindsight:fixture-id", null);
    migrateAgentMemory({ from, to, apply: true, now: "2026-01-01T00:00:00Z" });
    const store = new DedicatedEpisodicStore({ dbPath: to, agentName: "fixture-agent" });
    try {
      const fetchFn = (async () => new Response(JSON.stringify({ items: [{ id: "fixture-id", text: "synthetic content" }], total: 1 }))) as typeof fetch;
      const result = await syncHindsightBank({ bank: "fixture-bank", agent: "fixture-agent", apiUrl: "http://fixture.invalid", sink: createDedicatedHindsightSink(store), apply: false, fetchFn });
      expect(result.created).toBe(0);
      expect(rows()).toEqual([{ content: "synthetic content", source: "hindsight:fixture-id" }]);
    } finally { store.close(); }
  });

  test("does not invent provenance when the source has no explicit nonempty value", () => {
    for (const value of [null, ""]) {
      const sub = mkdtempSync(join(dir, "case-"));
      from = join(sub, "source.db"); to = join(sub, "destination.db");
      makeDatabases(value, null);
      const report = migrateAgentMemory({ from, to, agent: "fallback", apply: true, now: "2026-01-01T00:00:00Z" });
      expect(rows()[0].source).toBeNull();
      expect(report.sourcesBackfilled).toBe(0);
    }
  });

  test("does not use a default source when an older source schema lacks the column", () => {
    makeDatabases(null, null);
    const db = new Database(from);
    db.exec("ALTER TABLE neurons DROP COLUMN source");
    db.close();
    const report = migrateAgentMemory({ from, to, agent: "fallback", apply: true, now: "2026-01-01T00:00:00Z" });
    expect(rows()[0].source).toBeNull();
    expect(report.sourcesBackfilled).toBe(0);
  });

  test("backfills provenance added before the retirement fence", () => {
    makeDatabases(null, null);
    const initial = new Database(to);
    initial.exec("UPDATE memories SET updated_at = '2001-02-03 04:05:06' WHERE id = 1");
    initial.close();
    addUpdateTrigger();
    const report = migrateAgentMemory({
      from, to, apply: true, retire: true, now: "2026-01-01T00:00:00Z",
      beforeVerify: () => {
        const db = new Database(from);
        db.prepare("UPDATE neurons SET source = ? WHERE id = 'n1'").run(sourceKey);
        db.close();
      },
    });
    expect(report.retireRefused).toBeUndefined();
    expect(rows()[0].source).toBe(sourceKey);
    expect(report.sourcesBackfilled).toBe(1);
    const db = new Database(to, { readonly: true });
    expect(db.query("SELECT updated_at FROM memories WHERE id = 1").get()).toEqual({ updated_at: "2001-02-03 04:05:06" });
    db.close();
  });

  test("rolls back and does not count late provenance when final graph validation fails", () => {
    makeDatabases(null, null);
    const report = migrateAgentMemory({
      from, to, apply: true, retire: true, now: "2026-01-01T00:00:00Z",
      beforeVerify: () => {
        const db = new Database(from);
        db.prepare("UPDATE neurons SET source = ? WHERE id = 'n1'").run(sourceKey);
        db.exec("CREATE TABLE synapses (id TEXT PRIMARY KEY, source_id TEXT, target_id TEXT, type TEXT, weight REAL, metadata TEXT)");
        db.exec("INSERT INTO synapses VALUES ('edge', 'n1', 'n1', 'related', 1, '{\"value\":1e400}')");
        db.close();
      },
    });
    expect(report.retireRefused).toContain("metadata");
    expect(rows()[0].source).toBeNull();
    expect(report.sourcesBackfilled).toBe(0);
  });
});
