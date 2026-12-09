import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import { SessionStore } from "../../src/memory/session-store";
import {
  DatabaseSchemaTooNewError,
  addColumnIfMissing,
  applyMigrations,
  readSchemaVersion,
} from "../../src/memory/schema-version";

let dir: string;

beforeEach(() => {
  dir = join(tmpdir(), `anima-schema-version-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("applyMigrations", () => {
  test("records the version and runs the migration once", () => {
    const db = new Database(join(dir, "m.db"));
    let ran = 0;
    const options = {
      dbPath: join(dir, "m.db"),
      version: 2,
      migrate: (database: Database) => { ran++; database.exec("CREATE TABLE IF NOT EXISTS migrated (id TEXT)"); },
    };

    applyMigrations(db, options);
    applyMigrations(db, options);

    expect(ran).toBe(1);
    expect(readSchemaVersion(db)).toBe(2);
    db.close();
  });

  test("a throwing migration rolls back its statements and keeps the old version", () => {
    const db = new Database(join(dir, "rollback.db"));
    expect(() =>
      applyMigrations(db, {
        dbPath: join(dir, "rollback.db"),
        version: 2,
        migrate: (database: Database) => {
          database.exec("CREATE TABLE half (id TEXT)");
          throw new Error("disk I/O error");
        },
      }),
    ).toThrow("disk I/O error");

    const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='half'").all();
    expect(tables).toHaveLength(0);
    expect(readSchemaVersion(db)).toBe(0);
    db.close();
  });

  test("refuses a database written by a newer binary", () => {
    const path = join(dir, "newer.db");
    const db = new Database(path);
    db.exec("PRAGMA user_version=99");
    let ran = 0;

    expect(() =>
      applyMigrations(db, { dbPath: path, version: 1, migrate: () => { ran++; } }),
    ).toThrow(DatabaseSchemaTooNewError);
    expect(ran).toBe(0);
    db.close();
  });
});

describe("addColumnIfMissing", () => {
  test("adds the column once and reports whether it did", () => {
    const db = new Database(join(dir, "col.db"));
    db.exec("CREATE TABLE t (id TEXT)");
    expect(addColumnIfMissing(db, "t", "scope", "TEXT")).toBe(true);
    expect(addColumnIfMissing(db, "t", "scope", "TEXT")).toBe(false);
    db.close();
  });

  test("surfaces a failure that is not the column-already-exists case", () => {
    const db = new Database(join(dir, "missing-table.db"));
    // No such table: the old `try { ALTER } catch {}` shape hid this.
    expect(() => addColumnIfMissing(db, "absent", "scope", "TEXT")).toThrow();
    db.close();
  });
});

describe("AnimaEntityStore schema version", () => {
  test("initialize stamps PRAGMA user_version on a new database", async () => {
    const path = join(dir, "entity.db");
    const store = new AnimaEntityStore(path);
    await store.initialize();
    store.close();

    const db = new Database(path);
    expect(readSchemaVersion(db)).toBe(1);
    db.close();
  });

  test("initialize refuses a database a newer binary wrote", async () => {
    const path = join(dir, "entity-newer.db");
    const db = new Database(path);
    db.exec("CREATE TABLE neurons (id TEXT PRIMARY KEY)");
    db.exec("PRAGMA user_version=99");
    db.close();

    const store = new AnimaEntityStore(path);
    await expect(store.initialize()).rejects.toThrow(DatabaseSchemaTooNewError);
  });

  test("initialize upgrades a pre-versioning database and keeps its neurons", async () => {
    const path = join(dir, "entity-legacy.db");
    const db = new Database(path);
    db.exec(`
      CREATE TABLE neurons (
        id           TEXT PRIMARY KEY,
        type         TEXT NOT NULL,
        content      TEXT NOT NULL,
        metadata     TEXT NOT NULL DEFAULT '{}',
        access_count INTEGER NOT NULL DEFAULT 0,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      )
    `);
    db.exec("INSERT INTO neurons (id, type, content, created_at, updated_at) VALUES ('n1', 'fact', 'legacy fact', '2026-01-01', '2026-01-01')");
    db.close();

    const store = new AnimaEntityStore(path);
    await store.initialize();
    expect(store.getNeuron("n1")?.content).toBe("legacy fact");
    expect(await store.search("legacy", 5)).toHaveLength(1);
    store.close();

    const check = new Database(path);
    expect(readSchemaVersion(check)).toBe(1);
    check.close();
  });
});

describe("SessionStore schema version", () => {
  test("stamps PRAGMA user_version and refuses a newer database", () => {
    const path = join(dir, "sessions.db");
    new SessionStore(path).close();

    const db = new Database(path);
    expect(readSchemaVersion(db)).toBe(1);
    db.exec("PRAGMA user_version=99");
    db.close();

    expect(() => new SessionStore(path)).toThrow(DatabaseSchemaTooNewError);
  });
});

describe("applyMigrations lock ordering", () => {
  // Concurrent startup: two processes both see version 0 and both run the
  // migration. The version read must happen after the write reservation, or
  // the second one stamps an older version over the first one's newer schema.
  test("takes the write reservation before reading the version", () => {
    const path = join(dir, "concurrent.db");
    const a = new Database(path);
    a.exec("CREATE TABLE t (id TEXT)");
    a.exec("BEGIN IMMEDIATE");
    a.exec("PRAGMA user_version=5");

    const b = new Database(path);
    let ran = 0;
    try {
      // The writer above holds the lock: the second start must not run DDL
      // against a version it read before the lock.
      expect(() =>
        applyMigrations(b, { dbPath: path, version: 2, migrate: () => { ran++; } }),
      ).toThrow();
      expect(ran).toBe(0);
    } finally {
      a.exec("COMMIT");
      a.close();
      b.close();
    }

    // Once the lock is free the second start re-reads the stamp: the version
    // the first writer committed is newer than it supports.
    const c = new Database(path);
    expect(() =>
      applyMigrations(c, { dbPath: path, version: 2, migrate: () => { ran++; } }),
    ).toThrow(DatabaseSchemaTooNewError);
    expect(ran).toBe(0);
    c.close();
  });

  test("stamps the version the same transaction wrote", () => {
    const path = join(dir, "same-tx.db");
    const db = new Database(path);
    applyMigrations(db, { dbPath: path, version: 3, migrate: () => {} });

    const other = new Database(path);
    expect(readSchemaVersion(other)).toBe(3);
    other.close();
    db.close();
  });
});
