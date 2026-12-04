import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  if (!existsSync(toPath)) return 0;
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
    // A dry run never creates the destination.
    expect(existsSync(toPath)).toBe(false);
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
    // Only the source existed, so only the source needed a backup.
    expect(report.backups).toEqual([`${fromPath}.backup-2026-11-30T00-00-00-000Z`]);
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

describe("migrate-agent-memory safety fences", () => {
  test("dry run never creates the destination database or its directory", () => {
    makeSource(2);

    const nested = join(testDir, "not-yet", "episodic.db");
    const report = migrateAgentMemory({ from: fromPath, to: nested, agent: "fixture-agent" });

    expect(report.inserted).toBe(2);
    expect(existsSync(nested)).toBe(false);
    expect(existsSync(join(testDir, "not-yet"))).toBe(false);
  });

  test("dry run against an existing destination writes nothing to it", () => {
    makeSource(2);
    makeDedicatedWith("memory number 0");
    const before = readFileSync(toPath);

    migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent" });

    expect(readFileSync(toPath).equals(before)).toBe(true);
    expect(dedicatedCount()).toBe(1);
  });

  test("apply backs up the original destination before the store mutates it", () => {
    makeSource(1);
    makeDedicatedWith("memory number 1");

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      now: "2026-11-30T00:00:00.000Z",
    });

    const destinationBackup = report.backups.find((path) => path.startsWith(`${toPath}.backup-`));
    expect(destinationBackup).toBeDefined();
    const backupDb = new Database(destinationBackup!, { readonly: true });
    try {
      const rows = backupDb.prepare("SELECT content FROM memories").all() as Array<{ content: string }>;
      // The pre-migration content only: the backup predates the migrated row.
      expect(rows.map((row) => row.content)).toEqual(["memory number 1"]);
    } finally {
      backupDb.close();
    }
  });

  test("retire is refused when a source neuron exists only as a forgotten destination row", () => {
    makeSource(2);
    const store = new DedicatedEpisodicStore({ dbPath: toPath, agentName: "fixture-agent" });
    const written = store.insertRecord({
      memoryType: "reflection",
      content: "memory number 1",
      source: "fixture-agent",
      tags: [],
      confidence: 0.8,
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    store.close();
    const db = new Database(toPath);
    db.prepare("UPDATE memories SET is_active = 0 WHERE id = ?").run(written);
    db.close();

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      retire: true,
      now: "2026-11-30T00:00:00.000Z",
    });

    expect(report.retireRefused).toContain("only as forgotten");
    expect(report.inactiveConflicts).toBe(1);
    expect(existsSync(fromPath)).toBe(true);
  });

  test("retire verifies the final source snapshot, not the first read", () => {
    makeSource(2);

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      retire: true,
      now: "2026-11-30T00:00:00.000Z",
      // Simulates a writer that commits to the source after the first read.
      beforeVerify: () => {
        const db = new Database(fromPath);
        db.prepare(
          "INSERT INTO neurons (id, type, content, scope, tags, source, confidence, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          "late",
          "pulse",
          "a neuron written during migration",
          "observation",
          "[]",
          "pulse-cycle",
          0.7,
          "2026-11-30T00:00:00.000Z",
          "2026-11-30T00:00:00.000Z",
        );
        db.close();
      },
    });

    expect(report.retireRefused).toContain("final snapshot");
    expect(existsSync(fromPath)).toBe(true);
  });

  test("retire reconciles an edge written between the first read and the final snapshot", () => {
    makeSource(2);

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      retire: true,
      now: "2026-11-30T00:00:00.000Z",
      // A writer commits an edge between two already migrated neurons after the
      // first snapshot and before the final verification.
      beforeVerify: () => {
        const db = new Database(fromPath);
        db.prepare(
          "INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?)",
        ).run("syn-late", "source-0", "source-1", "reinforced_by", 0.9, JSON.stringify({ at: "late" }));
        db.close();
      },
    });

    // Retirement must not silently drop the edge: it is copied first.
    expect(report.retireRefused).toBeUndefined();
    expect(existsSync(fromPath)).toBe(false);
    const db = new Database(toPath, { readonly: true });
    try {
      const rows = db
        .prepare("SELECT type, weight FROM synapses ORDER BY type")
        .all() as Array<{ type: string; weight: number }>;
      expect(rows.map((row) => row.type)).toEqual(["reinforced_by", "relates_to"]);
      expect(rows.find((row) => row.type === "reinforced_by")!.weight).toBe(0.9);
    } finally {
      db.close();
    }
  });

  test("the cutover fence refuses a write that lands between the snapshot and the retire", () => {
    makeSource(2);
    let writerError: unknown;

    const report = migrateAgentMemory({
      from: fromPath,
      to: toPath,
      agent: "fixture-agent",
      apply: true,
      retire: true,
      now: "2026-11-30T00:00:00.000Z",
      // The window the fence exists to close: verification is done, the source
      // is not retired yet, and another process tries to commit a neuron.
      duringFence: () => {
        const writer = new Database(fromPath);
        // Do not wait out the fence: a real racing writer must be told no
        // rather than block until the file is renamed out from under it.
        writer.exec("PRAGMA busy_timeout = 0");
        try {
          writer
            .prepare(
              "INSERT INTO neurons (id, type, content, scope, tags, source, confidence, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              "raced",
              "pulse",
              "a neuron the fence must not lose",
              "observation",
              "[]",
              "pulse-cycle",
              0.7,
              "2026-11-30T00:00:00.000Z",
              "2026-11-30T00:00:00.000Z",
            );
        } catch (err) {
          writerError = err;
        } finally {
          writer.close();
        }
      },
    });

    // The racing write was refused, not silently absorbed: SQLITE_BUSY is the
    // only correct outcome, because the alternative is losing the neuron.
    expect(writerError).toBeDefined();
    expect(String((writerError as { code?: string }).code)).toContain("SQLITE_BUSY");
    // And the source was still retired, with no half-counted row in it.
    expect(report.retireRefused).toBeUndefined();
    expect(existsSync(fromPath)).toBe(false);
    const retired = new Database(report.retiredTo!, { readonly: true });
    try {
      const rows = retired
        .prepare("SELECT content FROM neurons ORDER BY content")
        .all() as Array<{ content: string }>;
      expect(rows.map((row) => row.content)).toEqual([
        "memory number 0",
        "memory number 1",
      ]);
    } finally {
      retired.close();
    }
  });
});
