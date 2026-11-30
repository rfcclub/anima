import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  migrateAgentMemory,
  readSourceNeurons,
  readSourceSynapses,
} from "../scripts/migrate-agent-memory";
import { DedicatedEpisodicStore } from "../src/memory/dedicated-episodic-store";

let testDir: string;
let fromPath: string;
let toPath: string;

/** A per-agent memory.db with the neuron graph ANIMA writes today. */
function makeSource(neuronCount = 3): void {
  const db = new Database(fromPath);
  db.exec(`
    CREATE TABLE neurons (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      content TEXT NOT NULL,
      scope TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      source TEXT,
      confidence REAL NOT NULL DEFAULT 0.5,
      metadata TEXT NOT NULL DEFAULT '{}',
      parent_ids TEXT,
      constraints TEXT,
      access_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE synapses (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      type TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      metadata TEXT NOT NULL DEFAULT '{}'
    )
  `);
  const insert = db.prepare(
    `INSERT INTO neurons (id, type, content, scope, tags, source, confidence, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < neuronCount; i++) {
    insert.run(
      `source-${i}`,
      i === 0 ? "pulse" : "reflection",
      `memory number ${i}`,
      i === 0 ? "observation" : "episode",
      JSON.stringify([`tag-${i}`]),
      i === 0 ? "pulse-cycle" : "think-do",
      i === 0 ? 0.9 : 0.6,
      "2026-11-01T00:00:00.000Z",
      "2026-11-02T00:00:00.000Z",
    );
  }
  db.prepare(
    "INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("syn-1", "source-0", "source-1", "relates_to", 0.7, JSON.stringify({ note: "edge" }));
  db.close();
}

/** A dedicated backend that already holds one of the source neurons. */
function makeDedicatedWith(content: string): void {
  const store = new DedicatedEpisodicStore({ dbPath: toPath, agentName: "fixture-agent" });
  store.insertRecord({
    memoryType: "reflection",
    content,
    source: "fixture-agent",
    tags: [],
    confidence: 0.8,
    createdAt: "2026-10-01T00:00:00.000Z",
  });
  store.close();
}

function dedicatedCount(): number {
  const db = new Database(toPath, { readonly: true });
  try {
    return (db.prepare("SELECT COUNT(*) as c FROM memories").get() as { c: number }).c;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "migrate-agent-memory-"));
  fromPath = join(testDir, "memory.db");
  toPath = join(testDir, "episodic.db");
});

afterEach(() => {
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
});

describe("migrate-agent-memory", () => {
  test("dry run writes nothing and reports what it would insert", () => {
    makeSource(3);

    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent" });

    expect(report.applied).toBe(false);
    expect(report.scanned).toBe(3);
    expect(report.inserted).toBe(3);
    expect(report.skipped).toBe(0);
    expect(report.synapses).toBe(1);
    expect(report.embeddings).toBe("keyword-only");
    expect(dedicatedCount()).toBe(0);
  });

  test("apply copies every neuron with its type, source, tags, confidence and timestamps", () => {
    makeSource(3);

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      now: "2026-11-30T00:00:00.000Z",
    });

    expect(report.inserted).toBe(3);
    expect(report.skipped).toBe(0);
    expect(report.backups).toHaveLength(2);
    for (const backup of report.backups) expect(existsSync(backup)).toBe(true);

    const store = new DedicatedEpisodicStore({ dbPath: toPath, agentName: "fixture-agent" });
    try {
      const first = store.findIdByContent("memory number 0");
      expect(first).toBeDefined();
      const entry = store.exportAll().neurons[0] as Record<string, unknown>;
      expect(entry).toBeDefined();
      const rows = store.exportAll().neurons as Array<Record<string, unknown>>;
      const migrated = rows.find((row) => row.content === "memory number 0")!;
      expect(migrated.scope).toBe("observation");
      expect(migrated.source).toBe("pulse-cycle");
      expect(migrated.tags).toEqual(["tag-0"]);
      expect(migrated.confidence).toBe(0.9);
      expect(migrated.createdAt).toBe("2026-11-01T00:00:00.000Z");
      expect(store.contentExists("memory number 1")).toBe(true);
      // The synapse between the two migrated neurons survives.
      const db = new Database(toPath, { readonly: true });
      try {
        const synapses = db.prepare("SELECT COUNT(*) as c FROM synapses").get() as { c: number };
        expect(synapses.c).toBe(1);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  });

  test("does not duplicate neurons already present in the dedicated backend", () => {
    makeSource(3);
    makeDedicatedWith("memory number 1");

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      now: "2026-11-30T00:00:00.000Z",
    });

    expect(report.inserted).toBe(2);
    expect(report.skipped).toBe(1);
    expect(dedicatedCount()).toBe(3);
  });

  test("a second run adds nothing", () => {
    makeSource(3);
    migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      now: "2026-11-30T00:00:00.000Z",
    });

    const second = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      now: "2026-11-30T01:00:00.000Z",
    });

    expect(second.inserted).toBe(0);
    expect(second.skipped).toBe(3);
    expect(dedicatedCount()).toBe(3);
  });

  test("retire moves the source aside only after every neuron is present", () => {
    makeSource(3);

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      retire: true,
      now: "2026-11-30T00:00:00.000Z",
    });

    expect(report.retireRefused).toBeUndefined();
    expect(report.retiredTo).toBe(`${fromPath}.retired-2026-11-30T00-00-00-000Z`);
    expect(existsSync(fromPath)).toBe(false);
    expect(existsSync(report.retiredTo!)).toBe(true);
    expect(dedicatedCount()).toBe(3);
  });

  test("retire is refused on a dry run", () => {
    makeSource(1);

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      retire: true,
    });

    expect(report.retireRefused).toContain("--apply");
    expect(existsSync(fromPath)).toBe(true);
  });

  test("a source with no neurons table migrates nothing and refuses retire", () => {
    new Database(fromPath).close();

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      retire: true,
      now: "2026-11-30T00:00:00.000Z",
    });

    expect(report.scanned).toBe(0);
    expect(report.inserted).toBe(0);
    expect(report.retiredTo).toBeUndefined();
    expect(existsSync(fromPath)).toBe(true);
  });

  test("old databases without scope/tags/source columns still migrate", () => {
    const db = new Database(fromPath);
    db.exec("CREATE TABLE neurons (id TEXT PRIMARY KEY, type TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
    db.prepare("INSERT INTO neurons (id, type, content, created_at) VALUES (?, ?, ?, ?)").run(
      "legacy",
      "pulse",
      "legacy neuron",
      "2026-01-01T00:00:00.000Z",
    );
    db.close();

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      now: "2026-11-30T00:00:00.000Z",
    });

    expect(report.inserted).toBe(1);
    const source = new Database(fromPath, { readonly: true });
    try {
      expect(readSourceNeurons(source, "fixture-agent")[0]!.scope).toBe("observation");
      expect(readSourceSynapses(source)).toEqual([]);
    } finally {
      source.close();
    }
  });
});
