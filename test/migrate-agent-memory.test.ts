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

describe("migrate-agent-memory source edge identities", () => {
  test("retire migrates edges with integer identifiers including zero", () => {
    const source = new Database(fromPath);
    source.exec("CREATE TABLE neurons (id INTEGER PRIMARY KEY, content TEXT NOT NULL)");
    source.exec("CREATE TABLE synapses (id INTEGER PRIMARY KEY, source_id INTEGER, target_id INTEGER, type TEXT, weight REAL, metadata TEXT)");
    source.exec("INSERT INTO neurons VALUES (0, 'zero'), (1, 'one')");
    source.exec("INSERT INTO synapses VALUES (1, 0, 1, 'related', 0.7, '{}')");
    source.close();

    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true });
    expect(report.skippedSynapses).toBe(0);
    expect(report.retireRefused).toBeUndefined();
    expect(report.retiredTo).toBeDefined();
    const target = new Database(toPath, { readonly: true });
    try {
      const edges = target.prepare("SELECT a.content AS source, b.content AS target FROM synapses s JOIN memories a ON a.id = s.source_id JOIN memories b ON b.id = s.target_id").all();
      expect(edges).toEqual([{ source: "zero", target: "one" }]);
    } finally { target.close(); }
  });

  test("an empty text identifier is mapped during the initial copy", () => {
    const source = new Database(fromPath);
    source.exec("CREATE TABLE neurons (id TEXT PRIMARY KEY, content TEXT NOT NULL)");
    source.exec("CREATE TABLE synapses (id TEXT PRIMARY KEY, source_id TEXT, target_id TEXT, type TEXT, weight REAL, metadata TEXT)");
    source.exec("INSERT INTO neurons VALUES ('', 'empty'), ('next', 'next')");
    source.exec("INSERT INTO synapses VALUES ('edge', '', 'next', 'related', 0.7, '{}')");
    source.close();

    const report = migrateAgentMemory({ from: fromPath, to: toPath, apply: true, retire: true });
    expect(report.skippedSynapses).toBe(0);
    expect(report.retiredTo).toBeDefined();
    const target = new Database(toPath, { readonly: true });
    try { expect(target.prepare("SELECT COUNT(*) AS count FROM synapses").get()).toEqual({ count: 1 }); }
    finally { target.close(); }
  });

  test("retire preserves exact signed 64-bit integer identifiers", () => {
    const source = new Database(fromPath);
    source.exec("CREATE TABLE neurons (id INTEGER PRIMARY KEY, content TEXT NOT NULL)");
    source.exec("CREATE TABLE synapses (id INTEGER PRIMARY KEY, source_id INTEGER, target_id INTEGER, type TEXT, weight REAL, metadata TEXT)");
    source.exec("INSERT INTO neurons VALUES (9007199254740993, 'large'), (-9223372036854775808, 'negative')");
    source.exec("INSERT INTO synapses VALUES (1, 9007199254740993, -9223372036854775808, 'related', 0.7, '{}')");
    expect(readSourceNeurons(source, "fixture-agent").map(n => n.id)).toContain("9007199254740993");
    expect(readSourceNeurons(source, "fixture-agent").map(n => n.id)).toContain("-9223372036854775808");
    expect(readSourceSynapses(source).map(s => [s.sourceId, s.targetId])).toEqual([["9007199254740993", "-9223372036854775808"]]);
    source.close();

    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true });
    expect(report.skippedSynapses).toBe(0);
    expect(report.retiredTo).toBeDefined();
    const target = new Database(toPath, { readonly: true });
    try {
      const edges = target.prepare("SELECT a.content AS source, b.content AS target FROM synapses s JOIN memories a ON a.id = s.source_id JOIN memories b ON b.id = s.target_id").all();
      expect(edges).toEqual([{ source: "large", target: "negative" }]);
    } finally { target.close(); }
  });

  test("apply refuses ambiguous normalized identifiers before touching the destination", () => {
    const source = new Database(fromPath);
    source.exec("CREATE TABLE neurons (id PRIMARY KEY, content TEXT NOT NULL)");
    source.prepare("INSERT INTO neurons VALUES (?, ?)").run(1, "integer");
    source.prepare("INSERT INTO neurons VALUES (?, ?)").run("1", "text");
    source.close();

    const absent = `${toPath}-absent`;
    expect(() => migrateAgentMemory({ from: fromPath, to: absent, apply: true, retire: true })).toThrow(/ambiguous/i);
    expect(existsSync(absent)).toBe(false);
    makeDedicatedWith("existing");
    const before = readFileSync(toPath);
    expect(() => migrateAgentMemory({ from: fromPath, to: toPath, apply: true, retire: true })).toThrow(/ambiguous/i);
    expect(readFileSync(toPath)).toEqual(before);
    expect(existsSync(fromPath)).toBe(true);
  });

  test("retire refuses an edge with an unresolved final endpoint", () => {
    makeSource(2);
    const report = migrateAgentMemory({
      from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true,
      beforeVerify: () => {
        const source = new Database(fromPath);
        source.prepare("INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?)")
          .run("dangling", "source-0", "missing", "late", 0.2, "{}");
        source.close();
      },
    });
    expect(report.retireRefused).toContain("missing");
    expect(report.retiredTo).toBeUndefined();
    expect(existsSync(fromPath)).toBe(true);
    const source = new Database(fromPath, { readonly: true });
    try { expect(source.prepare("SELECT COUNT(*) AS count FROM synapses").get()).toEqual({ count: 2 }); }
    finally { source.close(); }
  });

  test("retire refuses identifiers that become ambiguous after the initial copy", () => {
    const source = new Database(fromPath);
    source.exec("CREATE TABLE neurons (id PRIMARY KEY, content TEXT NOT NULL)");
    source.prepare("INSERT INTO neurons VALUES (?, ?)").run(1, "first");
    source.close();

    const report = migrateAgentMemory({
      from: fromPath, to: toPath, apply: true, retire: true,
      beforeVerify: () => {
        const late = new Database(fromPath);
        late.prepare("INSERT INTO neurons VALUES (?, ?)").run("1", "first");
        late.close();
      },
    });
    expect(report.retireRefused).toContain("ambiguous");
    expect(report.retiredTo).toBeUndefined();
    expect(existsSync(fromPath)).toBe(true);
  });

  test("retire refuses an unsupported BLOB endpoint", () => {
    makeSource(2);
    const report = migrateAgentMemory({
      from: fromPath, to: toPath, apply: true, retire: true,
      beforeVerify: () => {
        const source = new Database(fromPath);
        source.exec("INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES ('blob-edge', X'31', 'source-1', 'late', 0.2, '{}')");
        source.close();
      },
    });
    expect(report.retireRefused).toContain("endpoint cannot be mapped");
    expect(report.retiredTo).toBeUndefined();
    expect(existsSync(fromPath)).toBe(true);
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

  for (const changedField of ["weight", "metadata"] as const) {
    test(`retire refuses an edge whose ${changedField} changed after its initial copy`, () => {
      makeSource(2);
      const report = migrateAgentMemory({
        from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true,
        now: "2026-11-30T00:00:00.000Z",
        beforeVerify: () => {
          const source = new Database(fromPath);
          if (changedField === "weight") {
            source.prepare("UPDATE synapses SET weight = ? WHERE id = ?").run(0.9, "syn-1");
          } else {
            source.prepare("UPDATE synapses SET metadata = ? WHERE id = ?").run(JSON.stringify({ note: "updated" }), "syn-1");
          }
          source.close();
        },
      });

      expect(report.retireRefused).toContain("synapse");
      expect(report.retiredTo).toBeUndefined();
      expect(existsSync(fromPath)).toBe(true);
      const source = new Database(fromPath, { readonly: true });
      try {
        const edge = source.prepare("SELECT weight, metadata FROM synapses WHERE id = ?").get("syn-1") as { weight: number; metadata: string };
        expect(edge.weight).toBe(changedField === "weight" ? 0.9 : 0.7);
        expect(JSON.parse(edge.metadata)).toEqual({ note: changedField === "metadata" ? "updated" : "edge" });
      } finally { source.close(); }
      const target = new Database(toPath, { readonly: true });
      try {
        const edge = target.prepare("SELECT weight, metadata FROM synapses").get() as { weight: number; metadata: string };
        expect(edge.weight).toBe(0.7);
        expect(JSON.parse(edge.metadata)).toEqual({ note: "edge" });
      } finally { target.close(); }
    });
  }

  for (const payload of ["invalid-json-payload", '"scalar-payload"'] as const) {
    test(`retire refuses a late source metadata value it cannot compare: ${payload}`, () => {
      makeSource(2);
      const initial = new Database(fromPath);
      initial.prepare("UPDATE synapses SET metadata = ? WHERE id = ?").run("{}", "syn-1");
      initial.close();
      const report = migrateAgentMemory({
        from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true,
        beforeVerify: () => {
          const source = new Database(fromPath);
          source.prepare("UPDATE synapses SET metadata = ? WHERE id = ?").run(payload, "syn-1");
          source.close();
        },
      });
      expect(report.retireRefused).toContain("metadata");
      expect(report.retiredTo).toBeUndefined();
      expect(existsSync(fromPath)).toBe(true);
      const source = new Database(fromPath, { readonly: true });
      try { expect(source.prepare("SELECT metadata FROM synapses WHERE id = ?").get("syn-1")).toEqual({ metadata: payload }); }
      finally { source.close(); }
      const target = new Database(toPath, { readonly: true });
      try { expect(target.prepare("SELECT metadata FROM synapses").get()).toEqual({ metadata: "{}" }); }
      finally { target.close(); }
    });
  }

  test("does not copy an initially non-numeric source edge weight and refuses retirement", () => {
    makeSource(2);
    const source = new Database(fromPath);
    source.prepare("UPDATE synapses SET weight = ? WHERE id = ?").run("not-a-number", "syn-1");
    source.close();
    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true });
    expect(report.retireRefused).toContain("weight");
    expect(report.skippedSynapses).toBe(1);
    expect(existsSync(fromPath)).toBe(true);
    const kept = new Database(fromPath, { readonly: true });
    try { expect(kept.prepare("SELECT weight FROM synapses WHERE id = ?").get("syn-1")).toEqual({ weight: "not-a-number" }); }
    finally { kept.close(); }
    const target = new Database(toPath, { readonly: true });
    try { expect(target.prepare("SELECT COUNT(*) AS n FROM synapses").get()).toEqual({ n: 0 }); }
    finally { target.close(); }
  });

  test("retire refuses a late non-numeric source weight even when the old value was one", () => {
    makeSource(2);
    const source = new Database(fromPath);
    source.prepare("UPDATE synapses SET weight = 1 WHERE id = ?").run("syn-1");
    source.close();
    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true,
      beforeVerify: () => {
        const writer = new Database(fromPath);
        writer.prepare("UPDATE synapses SET weight = ? WHERE id = ?").run("not-a-number", "syn-1");
        writer.close();
      },
    });
    expect(report.retireRefused).toContain("weight");
    expect(existsSync(fromPath)).toBe(true);
    const kept = new Database(fromPath, { readonly: true });
    try { expect(kept.prepare("SELECT weight FROM synapses WHERE id = ?").get("syn-1")).toEqual({ weight: "not-a-number" }); }
    finally { kept.close(); }
    const target = new Database(toPath, { readonly: true });
    try { expect(target.prepare("SELECT weight FROM synapses").get()).toEqual({ weight: 1 }); }
    finally { target.close(); }
  });

  test("does not retire an edge whose integer weight cannot be represented exactly in JavaScript", () => {
    const source = new Database(fromPath);
    source.exec(`CREATE TABLE neurons (id TEXT PRIMARY KEY, content TEXT NOT NULL);
      CREATE TABLE synapses (id TEXT PRIMARY KEY, source_id TEXT, target_id TEXT, type TEXT, weight INTEGER, metadata TEXT);
      INSERT INTO neurons VALUES ('a', 'alpha'), ('b', 'beta');
      INSERT INTO synapses VALUES ('edge', 'a', 'b', 'related', 9007199254740993, '{}');`);
    source.close();
    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true });
    expect(report.retireRefused).toContain("weight");
    expect(report.skippedSynapses).toBe(1);
    expect(existsSync(fromPath)).toBe(true);
    const kept = new Database(fromPath, { readonly: true });
    try { expect(kept.prepare("SELECT CAST(weight AS TEXT) AS weight FROM synapses").get()).toEqual({ weight: "9007199254740993" }); }
    finally { kept.close(); }
  });

  test("does not retire or copy a non-finite source edge weight", () => {
    makeSource(2);
    const source = new Database(fromPath);
    source.exec("UPDATE synapses SET weight = 1e999 WHERE id = 'syn-1'");
    source.close();
    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true });
    expect(report.retireRefused).toContain("weight");
    expect(report.skippedSynapses).toBe(1);
    expect(existsSync(fromPath)).toBe(true);
  });

  test("does not copy an initially unreadable source metadata payload even without retirement", () => {
    makeSource(2);
    const source = new Database(fromPath);
    source.prepare("UPDATE synapses SET metadata = ? WHERE id = ?").run("invalid-payload", "syn-1");
    source.close();
    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true });
    expect(report.skippedSynapses).toBe(1);
    expect(existsSync(fromPath)).toBe(true);
    const target = new Database(toPath, { readonly: true });
    try { expect(target.prepare("SELECT COUNT(*) AS n FROM synapses").get()).toEqual({ n: 0 }); }
    finally { target.close(); }
  });

  for (const payload of ['{"large":9007199254740993}', '{"huge":1e400}']) {
    test(`does not copy or retire metadata that cannot round-trip: ${payload}`, () => {
      makeSource(2);
      const source = new Database(fromPath);
      source.prepare("UPDATE synapses SET metadata = ? WHERE id = ?").run(payload, "syn-1");
      source.close();
      const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true });
      expect(report.retireRefused).toContain("metadata");
      expect(report.skippedSynapses).toBe(1);
      expect(existsSync(fromPath)).toBe(true);
      const kept = new Database(fromPath, { readonly: true });
      try { expect(kept.prepare("SELECT metadata FROM synapses WHERE id = ?").get("syn-1")).toEqual({ metadata: payload }); }
      finally { kept.close(); }
      const target = new Database(toPath, { readonly: true });
      try { expect(target.prepare("SELECT COUNT(*) AS n FROM synapses").get()).toEqual({ n: 0 }); }
      finally { target.close(); }
    });
  }

  test("retire refuses an existing destination edge with unreadable metadata", () => {
    makeSource(2);
    const source = new Database(fromPath);
    source.prepare("UPDATE synapses SET metadata = ? WHERE id = ?").run("{}", "syn-1");
    source.close();
    const store = new DedicatedEpisodicStore({ dbPath: toPath, agentName: "fixture-agent" });
    const fromId = store.insertRecord({ memoryType: "reflection", content: "memory number 0", source: "fixture", tags: [], confidence: 0.8, createdAt: "2026-01-01" });
    const toId = store.insertRecord({ memoryType: "reflection", content: "memory number 1", source: "fixture", tags: [], confidence: 0.8, createdAt: "2026-01-01" });
    store.insertSynapse({ sourceId: fromId, targetId: toId, type: "relates_to", weight: 0.7, metadata: {} });
    store.close();
    const target = new Database(toPath);
    target.prepare("UPDATE synapses SET metadata = ?").run("invalid-destination-payload");
    target.close();
    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true });
    expect(report.retireRefused).toContain("metadata");
    expect(report.retiredTo).toBeUndefined();
    expect(existsSync(fromPath)).toBe(true);
    const preserved = new Database(toPath, { readonly: true });
    try { expect(preserved.prepare("SELECT metadata FROM synapses").get()).toEqual({ metadata: "invalid-destination-payload" }); }
    finally { preserved.close(); }
  });

  test("retire keeps an existing destination edge when its payload conflicts", () => {
    makeSource(2);
    const store = new DedicatedEpisodicStore({ dbPath: toPath, agentName: "fixture-agent" });
    const fromId = store.insertRecord({ memoryType: "reflection", content: "memory number 0", source: "fixture", tags: [], confidence: 0.8, createdAt: "2026-01-01" });
    const toId = store.insertRecord({ memoryType: "reflection", content: "memory number 1", source: "fixture", tags: [], confidence: 0.8, createdAt: "2026-01-01" });
    store.insertSynapse({ sourceId: fromId, targetId: toId, type: "relates_to", weight: 0.3, metadata: { note: "destination" } });
    store.close();

    const report = migrateAgentMemory({ from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true, now: "2026-11-30T00:00:00.000Z" });
    expect(report.retireRefused).toContain("synapse");
    expect(existsSync(fromPath)).toBe(true);
    const source = new Database(fromPath, { readonly: true });
    try {
      const edge = source.prepare("SELECT weight, metadata FROM synapses WHERE id = ?").get("syn-1") as { weight: number; metadata: string };
      expect(edge.weight).toBe(0.7);
      expect(JSON.parse(edge.metadata)).toEqual({ note: "edge" });
    } finally { source.close(); }
    const target = new Database(toPath, { readonly: true });
    try {
      const edge = target.prepare("SELECT weight, metadata FROM synapses").get() as { weight: number; metadata: string };
      expect(edge.weight).toBe(0.3);
      expect(JSON.parse(edge.metadata)).toEqual({ note: "destination" });
    } finally { target.close(); }
  });

  test("retire rolls back a newly reconciled edge when a later edge conflicts", () => {
    makeSource(2);
    const report = migrateAgentMemory({
      from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true,
      now: "2026-11-30T00:00:00.000Z",
      beforeVerify: () => {
        const source = new Database(fromPath);
        source.prepare("UPDATE synapses SET weight = ? WHERE id = ?").run(0.9, "syn-1");
        // Give the late row an earlier rowid so it is reconciled before the conflict.
        source.prepare("INSERT INTO synapses (rowid, id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(0, "late", "source-0", "source-1", "late_edge", 0.4, "{}");
        expect(readSourceSynapses(source).map((edge) => edge.type)).toEqual(["late_edge", "relates_to"]);
        source.close();
      },
    });
    expect(report.retireRefused).toContain("synapse");
    expect(existsSync(fromPath)).toBe(true);
    const target = new Database(toPath, { readonly: true });
    try {
      const edges = target.prepare("SELECT type FROM synapses ORDER BY type").all() as Array<{ type: string }>;
      expect(edges.map((edge) => edge.type)).toEqual(["relates_to"]);
    } finally { target.close(); }
  });

  test("retire accepts matching metadata regardless of object key order", () => {
    makeSource(2);
    const source = new Database(fromPath);
    source.prepare("UPDATE synapses SET metadata = ? WHERE id = ?").run('{ "b" : 2, "a" : 1 }', "syn-1");
    source.close();
    const store = new DedicatedEpisodicStore({ dbPath: toPath, agentName: "fixture-agent" });
    const fromId = store.insertRecord({ memoryType: "reflection", content: "memory number 0", source: "fixture", tags: [], confidence: 0.8, createdAt: "2026-01-01" });
    const toId = store.insertRecord({ memoryType: "reflection", content: "memory number 1", source: "fixture", tags: [], confidence: 0.8, createdAt: "2026-01-01" });
    store.insertSynapse({ sourceId: fromId, targetId: toId, type: "relates_to", weight: 0.7, metadata: { a: 1, b: 2 } });
    expect(store.synapseExists(fromId, toId, "relates_to")).toBe(true);
    expect(store.synapseExists(fromId, toId, "not-present")).toBe(false);
    store.close();

    const report = migrateAgentMemory({
      from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true,
      now: "2026-11-30T00:00:00.000Z",
      beforeVerify: () => {
        const source = new Database(fromPath);
        source.prepare("INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?)")
          .run("late", "source-0", "source-1", "new_edge", 0.4, "{}");
        source.close();
      },
    });
    expect(report.retireRefused).toBeUndefined();
    expect(report.retiredTo).toBeDefined();
    expect(existsSync(fromPath)).toBe(false);
    const target = new Database(toPath, { readonly: true });
    try {
      expect(target.prepare("SELECT type FROM synapses ORDER BY type").all()).toEqual([
        { type: "new_edge" }, { type: "relates_to" },
      ]);
    } finally { target.close(); }
  });

  test("retire refuses divergent duplicate source edge keys", () => {
    makeSource(2);
    const report = migrateAgentMemory({
      from: fromPath, to: toPath, agent: "fixture-agent", apply: true, retire: true,
      now: "2026-11-30T00:00:00.000Z",
      beforeVerify: () => {
        const source = new Database(fromPath);
        source.prepare("INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?)")
          .run("duplicate", "source-0", "source-1", "relates_to", 0.1, JSON.stringify({ note: "other" }));
        source.close();
      },
    });
    expect(report.retireRefused).toContain("synapse");
    expect(report.retireRefused).toContain(JSON.stringify(["source-0", "source-1", "relates_to"]));
    expect(existsSync(fromPath)).toBe(true);
    const source = new Database(fromPath, { readonly: true });
    try {
      const edges = source.prepare("SELECT id, weight, metadata FROM synapses ORDER BY id").all() as Array<{ id: string; weight: number; metadata: string }>;
      expect(edges.map(({ id, weight, metadata }) => ({ id, weight, metadata: JSON.parse(metadata) }))).toEqual([
        { id: "duplicate", weight: 0.1, metadata: { note: "other" } },
        { id: "syn-1", weight: 0.7, metadata: { note: "edge" } },
      ]);
    } finally { source.close(); }
    const target = new Database(toPath, { readonly: true });
    try {
      const edges = target.prepare("SELECT weight, metadata FROM synapses").all() as Array<{ weight: number; metadata: string }>;
      expect(edges.map(({ weight, metadata }) => ({ weight, metadata: JSON.parse(metadata) }))).toEqual([
        { weight: 0.7, metadata: { note: "edge" } },
      ]);
    } finally { target.close(); }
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
