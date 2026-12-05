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
    BEGIN UPDATE memories SET updated_at = CURRENT_TIMESTAMP WHERE id = OLD.id; END`);
  db.close();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "provenance-test-"));
  from = join(dir, "source.db");
  to = join(dir, "destination.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("migration duplicate source provenance", () => {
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
