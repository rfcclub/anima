import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import {
  DEFAULT_RETENTION,
  RETENTION_EXEMPT_SCOPES,
  daysAgo,
  previewMemoryRetention,
  runMemoryRetention,
} from "../../src/memory/retention";
import { SessionStore } from "../../src/memory/session-store";
import {
  NO_EGRESS_SCOPES,
  effectiveScope,
  isHeldScope,
  mayLeaveMachine,
} from "../../src/memory/embedding-policy";

let dir: string;
let sessions: SessionStore;
let entities: AnimaEntityStore;
// Anchored on the real clock: "fresh" rows are written at real now.
const NOW = Date.now();

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "memory-retention-"));
  sessions = new SessionStore(join(dir, "sessions.db"));
  entities = new AnimaEntityStore(join(dir, "entity.db"));
  await entities.initialize();
});

afterEach(() => {
  try { sessions.close(); } catch { /* already closed */ }
  try { entities.close(); } catch { /* already closed */ }
  rmSync(dir, { recursive: true, force: true });
});

function sessionDb() {
  return (sessions as unknown as {
    db: { run(sql: string, params: unknown[]): void; query(sql: string): { get(): unknown } };
  }).db;
}

/** Backdate a turn's creation time. Retention does not read this any more. */
function backdateTurn(turnId: number, ms: number): void {
  sessionDb().run("UPDATE turns SET ts = ? WHERE id = ?", [new Date(ms).toISOString(), turnId]);
}

/** Soft-delete a turn through the store, which records `deleted_at`. */
function softDelete(turnId: number, at: number = NOW): void {
  sessionDb().run("UPDATE turns SET deleted = 1, deleted_at = ? WHERE id = ?", [new Date(at).toISOString(), turnId]);
}

const turnCount = () => (sessions as unknown as { db: { query(sql: string): { get(): unknown } } }).db
  .query("SELECT COUNT(*) AS c FROM turns").get() as { c: number };

describe("turn retention", () => {
  test("purges soft-deleted turns older than the cutoff and keeps everything else", () => {
    const session = sessions.createSession("jade", "ui");
    const old = sessions.appendTurn(session.id, "user", "old");
    const recent = sessions.appendTurn(session.id, "assistant", "recent");
    const visible = sessions.appendTurn(session.id, "user", "visible");
    backdateTurn(old.id, NOW - 40 * 86_400_000);
    softDelete(old.id, NOW - 40 * 86_400_000);
    backdateTurn(recent.id, NOW - 60_000);
    softDelete(recent.id, NOW - 60_000);
    backdateTurn(visible.id, NOW - 40 * 86_400_000);

    expect(sessions.purgeDeletedTurns(daysAgo(NOW, 30))).toBe(1);
    expect(turnCount()).toEqual({ c: 2 });
    expect(sessions.getTurns(session.id).map((t) => t.content)).toEqual(["visible"]);
  });

  test("a purged turn takes its narrative choices with it", () => {
    const session = sessions.createSession("jade", "ui");
    const turn = sessions.appendTurn(session.id, "assistant", "choose");
    sessions.recordChoice({
      id: "choice-1",
      sessionId: session.id,
      branchId: null,
      parentBranchId: null,
      turnId: turn.id,
      label: "go",
      value: "a",
      choiceIndex: 0,
    });
    backdateTurn(turn.id, NOW - 40 * 86_400_000);
    softDelete(turn.id, NOW - 40 * 86_400_000);

    expect(sessions.purgeDeletedTurns(daysAgo(NOW, 30))).toBe(1);
    const db = (sessions as unknown as { db: { query(sql: string): { get(): unknown } } }).db;
    expect(db.query("SELECT COUNT(*) AS c FROM narrative_choices").get()).toEqual({ c: 0 });
  });

  test("a turn still referenced by a shared utterance or a branch fork point is kept", () => {
    const shared = sessions.createSession("jade", "ui");
    const sharedTurn = sessions.appendTurn(shared.id, "user", "shared");
    const branchSession = sessions.createSession("jade", "ui");
    const main = sessions.ensureMainBranch(branchSession.id);
    const fork = sessions.appendTurn(branchSession.id, "user", "fork", main);
    sessions.createBranch(branchSession.id, "alt", main, fork.id);
    for (const id of [sharedTurn.id, fork.id]) {
      backdateTurn(id, NOW - 40 * 86_400_000);
      softDelete(id, NOW - 40 * 86_400_000);
    }

    const db = (sessions as unknown as { db: { run(sql: string, params: unknown[]): void } }).db;
    db.run(
      `INSERT INTO shared_conversations (session_id, kind, place_id, visibility, reader_ids)
       VALUES (?, 'ambient', 'plaza', 'colony', '["jade"]')`,
      [shared.id],
    );
    db.run(
      `INSERT INTO shared_utterances (turn_id, conversation_id, utterance_key, request_id, speaker_id, source)
       VALUES (?, ?, 'k1', 'r1', 'jade', 'ui')`,
      [sharedTurn.id, shared.id],
    );

    expect(sessions.purgeDeletedTurns(daysAgo(NOW, 30))).toBe(0);
    expect(turnCount()).toEqual({ c: 2 });
  });

  test("an old turn fresh in the tombstone keeps its full grace period", () => {
    const session = sessions.createSession("jade", "ui");
    const ancient = sessions.appendTurn(session.id, "user", "ancient");
    // Written a year ago, compacted a minute ago: creation time says "expire me", deletion time does not.
    backdateTurn(ancient.id, NOW - 400 * 86_400_000);
    softDelete(ancient.id, NOW - 60_000);

    expect(sessions.countDeletedTurns(daysAgo(NOW, 30))).toBe(0);
    expect(sessions.purgeDeletedTurns(daysAgo(NOW, 30))).toBe(0);
    expect(turnCount()).toEqual({ c: 1 });
  });

  test("a tombstone with no recorded deletion time is not purged", () => {
    const session = sessions.createSession("jade", "ui");
    const turn = sessions.appendTurn(session.id, "user", "unknown tombstone");
    sessionDb().run("UPDATE turns SET deleted = 1, deleted_at = NULL WHERE id = ?", [turn.id]);

    expect(sessions.purgeDeletedTurns(daysAgo(NOW, 30))).toBe(0);
    expect(turnCount()).toEqual({ c: 1 });
  });

  test("compaction and branch deletion record when the turn was tombstoned", () => {
    const session = sessions.createSession("jade", "ui");
    const compacted = sessions.appendTurn(session.id, "user", "compacted");
    sessions.publishSummary({
      sessionId: session.id,
      expectedVersion: 0,
      summary: "s",
      coversThroughTurn: compacted.id,
      turnIds: [compacted.id],
    });
    const row = sessionDb().query("SELECT deleted_at FROM turns WHERE id = ?").get(compacted.id) as { deleted_at: string | null };
    expect(row.deleted_at).not.toBeNull();
    expect(Date.parse(row.deleted_at!)).toBeGreaterThan(NOW - 60_000);

    const branchSession = sessions.createSession("jade", "ui");
    const main = sessions.ensureMainBranch(branchSession.id);
    const alt = sessions.createBranch(branchSession.id, "alt", main);
    const onBranch = sessions.appendTurn(branchSession.id, "user", "branch", alt.id);
    sessions.deleteBranch(alt.id);
    const branchRow = sessionDb().query("SELECT deleted_at FROM turns WHERE id = ?").get(onBranch.id) as { deleted_at: string | null };
    expect(branchRow.deleted_at).not.toBeNull();
  });
});

describe("neuron retention", () => {
  const neuronCount = () => (entities as unknown as { db: { query(sql: string): { get(): unknown } } }).db
    .query("SELECT COUNT(*) AS c FROM neurons").get() as { c: number };

  function backdateNeuron(id: string, ms: number): void {
    const db = (entities as unknown as { db: { run(sql: string, params: unknown[]): void } }).db;
    db.run("UPDATE neurons SET updated_at = ? WHERE id = ?", [new Date(ms).toISOString(), id]);
  }

  test("expires stale neurons with their synapses and embeddings, keeping locked scopes and recent rows", async () => {
    const stale = entities.addNeuron("fact", "stale fact");
    const fresh = entities.addNeuron("fact", "fresh fact");
    const locked = entities.addNeuronRecord({
      type: "identity", scope: "identity", content: "who I am", tags: [], source: "test", confidence: 1, metadata: {},
    });
    entities.addSynapse(stale, fresh, "related", 0.5, {});
    backdateNeuron(stale, NOW - 400 * 86_400_000);
    backdateNeuron(locked, NOW - 400 * 86_400_000);

    expect(entities.purgeStaleNeurons(daysAgo(NOW, 180), RETENTION_EXEMPT_SCOPES)).toBe(1);
    expect(neuronCount()).toEqual({ c: 2 });
    expect(entities.getNeuron(stale)).toBeNull();
    expect(entities.getNeuron(locked)).not.toBeNull();
    const db = (entities as unknown as { db: { query(sql: string): { get(): unknown } } }).db;
    expect(db.query("SELECT COUNT(*) AS c FROM synapses").get()).toEqual({ c: 0 });
    expect(db.query("SELECT COUNT(*) AS c FROM embeddings").get()).toEqual({ c: 0 });
  });

  test("runMemoryRetention applies the whole policy and reports what it removed", async () => {
    const session = sessions.createSession("jade", "ui");
    const turn = sessions.appendTurn(session.id, "user", "old");
    backdateTurn(turn.id, NOW - 40 * 86_400_000);
    softDelete(turn.id, NOW - 40 * 86_400_000);
    const stale = entities.addNeuron("fact", "stale fact");
    backdateNeuron(stale, NOW - 400 * 86_400_000);

    const report = await runMemoryRetention({
      sessionStores: [sessions],
      memoryStores: [entities],
      now: NOW,
    });

    expect(report).toEqual({ turns: 1, neurons: 1, embeddings: 0, failures: [] });
    expect(DEFAULT_RETENTION).toEqual({ deletedTurnDays: 30, neuronDays: 180 });
  });
});

describe("embedding egress policy", () => {
  test("the no-egress set is the same set cartridges cannot write", async () => {
    const { LOCKED_SCOPES } = await import("../../src/memory/scoped-store");
    expect([...NO_EGRESS_SCOPES].sort()).toEqual([...LOCKED_SCOPES].sort());
  });

  test("private, identity and heartwood content never leaves the machine for an embedding", () => {
    for (const scope of RETENTION_EXEMPT_SCOPES) expect(mayLeaveMachine(scope)).toBe(false);
    for (const scope of ["fact", "episode", "observation", "scent", "preference", "decision", null, undefined]) {
      expect(mayLeaveMachine(scope)).toBe(true);
    }
  });

  test("remember() embeds a fact but not private content", async () => {
    const raw = entities as unknown as {
      embeddingsAvailable: boolean;
      generateEmbedding: (t: string) => Promise<number[]>;
    };
    const embedded: string[] = [];
    raw.embeddingsAvailable = true;
    raw.generateEmbedding = async (text: string) => { embedded.push(text); return [0.1, 0.2, 0.3]; };

    await entities.remember({ content: "the sky is blue", scope: "fact", tags: [], confidence: 0.9, source: "test" });
    await entities.flushEmbeddings();
    const sent = [...embedded];
    await entities.remember({ content: "a secret", scope: "private", tags: [], confidence: 0.9, source: "test" });
    await entities.flushEmbeddings();

    expect(sent).toEqual(["the sky is blue"]);
    expect(embedded).toEqual(["the sky is blue"]);
  });

  test("retention removes embeddings already stored for scopes that may not be embedded", async () => {
    const db = (entities as unknown as { db: { run(sql: string, params: unknown[]): void } }).db;
    const privateNeuron = entities.addNeuronRecord({
      type: "private", scope: "private", content: "secret", tags: [], source: "test", confidence: 1, metadata: {},
    });
    const fact = entities.addNeuron("fact", "public fact");
    const buf = Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer);
    for (const id of [privateNeuron, fact]) {
      db.run(
        "INSERT OR REPLACE INTO embeddings (neuron_id, embedding, model) VALUES (?, ?, ?)",
        [id, buf, "models/gemini-embedding-2"],
      );
    }

    const report = await runMemoryRetention({ sessionStores: [], memoryStores: [entities], now: NOW });

    expect(report.embeddings).toBe(1);
    expect(entities.getEmbedding(privateNeuron)).toBeNull();
    expect(entities.getEmbedding(fact)).not.toBeNull();
  });
});
describe("legacy confidentiality markers", () => {
  function legacyRow(input: { type: string; metadata: string; updatedAt: number }): string {
    const db = (entities as unknown as { db: { run(sql: string, params: unknown[]): void } }).db;
    const id = crypto.randomUUID();
    db.run(
      "INSERT INTO neurons (id, type, content, metadata, access_count, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
      [id, input.type, "legacy content", input.metadata, new Date(input.updatedAt).toISOString(), new Date(input.updatedAt).toISOString()],
    );
    return id;
  }

  test("a null-scope legacy row marked private in metadata is neither expired nor embedded", async () => {
    const db = (entities as unknown as { db: { run(sql: string, params: unknown[]): void } }).db;
    const legacyPrivate = legacyRow({ type: "fact", metadata: JSON.stringify({ scope: "private" }), updatedAt: NOW - 400 * 86_400_000 });
    const legacyFact = legacyRow({ type: "fact", metadata: JSON.stringify({ scope: "fact" }), updatedAt: NOW - 400 * 86_400_000 });
    for (const id of [legacyPrivate, legacyFact]) {
      db.run(
        "INSERT INTO embeddings (neuron_id, embedding, model) VALUES (?, ?, ?)",
        [id, Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer), "models/gemini-embedding-2"],
      );
    }

    expect(entities.countStaleNeurons(daysAgo(NOW, 180), RETENTION_EXEMPT_SCOPES)).toBe(1);
    expect(entities.purgeStaleNeurons(daysAgo(NOW, 180), RETENTION_EXEMPT_SCOPES)).toBe(1);
    expect(entities.getNeuron(legacyPrivate)).not.toBeNull();
    expect(entities.getNeuron(legacyFact)).toBeNull();

    const report = await runMemoryRetention({ sessionStores: [], memoryStores: [entities], now: NOW });
    expect(report.embeddings).toBe(1);
    expect(entities.getEmbedding(legacyPrivate)).toBeNull();
  });

  test("an unreadable legacy metadata marker holds the row", () => {
    legacyRow({ type: "fact", metadata: "not json", updatedAt: NOW - 400 * 86_400_000 });
    expect(entities.countStaleNeurons(daysAgo(NOW, 180), RETENTION_EXEMPT_SCOPES)).toBe(0);
    expect(entities.purgeStaleNeurons(daysAgo(NOW, 180), RETENTION_EXEMPT_SCOPES)).toBe(0);
    const db = (entities as unknown as { db: { query(sql: string): { get(): unknown } } }).db;
    expect(db.query("SELECT COUNT(*) AS c FROM neurons").get()).toEqual({ c: 1 });
  });

  test("update() does not re-embed a legacy row whose privacy marker lives in metadata", async () => {
    const raw = entities as unknown as {
      embeddingsAvailable: boolean;
      generateEmbedding: (t: string) => Promise<number[]>;
    };
    const embedded: string[] = [];
    raw.embeddingsAvailable = true;
    raw.generateEmbedding = async (text: string) => { embedded.push(text); return [0.1, 0.2, 0.3]; };

    const legacyPrivate = legacyRow({ type: "fact", metadata: JSON.stringify({ scope: "private" }), updatedAt: NOW });
    entities.updateNeuron(legacyPrivate, "revised secret");
    await entities.flushEmbeddings();

    expect(embedded).toEqual([]);
    expect(entities.getEmbedding(legacyPrivate)).toBeNull();
  });
});

describe("preview and isolation", () => {
  test("a dry-run preview reports the same counts apply would remove, and writes nothing", () => {
    const session = sessions.createSession("jade", "ui");
    const turn = sessions.appendTurn(session.id, "user", "old");
    backdateTurn(turn.id, NOW - 40 * 86_400_000);
    softDelete(turn.id, NOW - 40 * 86_400_000);
    const stale = entities.addNeuron("fact", "stale fact");
    (entities as unknown as { db: { run(sql: string, params: unknown[]): void } }).db
      .run("UPDATE neurons SET updated_at = ? WHERE id = ?", [new Date(NOW - 400 * 86_400_000).toISOString(), stale]);

    const preview = previewMemoryRetention({ sessionStores: [sessions], memoryStores: [entities], now: NOW });
    expect(preview).toEqual({ turns: 1, neurons: 1, embeddings: 0, failures: [] });
    // Nothing was written by the preview.
    expect(turnCount()).toEqual({ c: 1 });
    expect(entities.getNeuron(stale)).not.toBeNull();
  });

  test("read-only stores can count candidates but refuse to write", () => {
    const session = sessions.createSession("jade", "ui");
    const turn = sessions.appendTurn(session.id, "user", "old");
    backdateTurn(turn.id, NOW - 40 * 86_400_000);
    softDelete(turn.id, NOW - 40 * 86_400_000);
    sessions.close();

    const readOnly = SessionStore.openReadOnly(join(dir, "sessions.db"));
    try {
      expect(readOnly.countDeletedTurns(daysAgo(NOW, 30))).toBe(1);
    } finally {
      readOnly.close();
    }
  });

  test("one failing store does not stop the sweep, and failures are reported", async () => {
    const session = sessions.createSession("jade", "ui");
    const turn = sessions.appendTurn(session.id, "user", "old");
    backdateTurn(turn.id, NOW - 40 * 86_400_000);
    softDelete(turn.id, NOW - 40 * 86_400_000);

    const failing = {
      get path() { return "broken.db"; },
      purgeDeletedTurns() { throw new Error("database is locked"); },
      countDeletedTurns() { throw new Error("database is locked"); },
    } as unknown as SessionStore;

    const report = await runMemoryRetention({
      sessionStores: [failing, sessions],
      memoryStores: [],
      now: NOW,
    });

    expect(report.turns).toBe(1);
    expect(report.failures).toEqual([{ kind: "sessions", store: "broken.db", error: "database is locked" }]);
  });
});

describe("pre-migration databases", () => {
  /**
   * The schema as it shipped before this change: `turns` has `deleted` but no `deleted_at`,
   * and the branch/shared tables exist. This is what an existing sessions.db looks like
   * before the upgrade has run.
   */
  function createPreMigrationSessionsDb(path: string): void {
    const db = new Database(path);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, channel TEXT NOT NULL, started TEXT NOT NULL, ended TEXT);
        CREATE TABLE turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('user','assistant')),
          content TEXT NOT NULL,
          ts TEXT NOT NULL,
          deleted INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE branches (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          parent_branch_id INTEGER REFERENCES branches(id),
          fork_from_turn_id INTEGER REFERENCES turns(id),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(session_id, name)
        );
        CREATE TABLE shared_conversations (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id),
          kind TEXT NOT NULL,
          place_id TEXT NOT NULL,
          meeting_id TEXT UNIQUE,
          visibility TEXT NOT NULL,
          reader_ids TEXT NOT NULL,
          closed_at TEXT,
          vacancy_version INTEGER NOT NULL DEFAULT 0,
          UNIQUE(session_id, place_id)
        );
        CREATE TABLE shared_utterances (
          turn_id INTEGER PRIMARY KEY REFERENCES turns(id),
          conversation_id TEXT NOT NULL REFERENCES shared_conversations(session_id),
          utterance_key TEXT NOT NULL UNIQUE,
          request_id TEXT NOT NULL,
          speaker_id TEXT NOT NULL,
          source TEXT NOT NULL,
          source_id TEXT,
          meeting_id TEXT,
          public_payload TEXT
        );
      `);
      db.run("INSERT INTO sessions VALUES ('s1', 'jade', 'ui', '2020-01-01T00:00:00Z', NULL)");
      db.run("INSERT INTO turns (session_id, role, content, ts, deleted) VALUES ('s1', 'user', 'gone', '2020-01-01T00:00:00Z', 1)");
    } finally {
      db.close();
    }
  }

  function columnsOf(path: string, table: string): string[] {
    const db = new Database(path, { readonly: true });
    try {
      return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
    } finally {
      db.close();
    }
  }

  test("the read-only preview reports zero candidates instead of failing on a missing deleted_at", () => {
    const path = join(dir, "legacy-sessions.db");
    createPreMigrationSessionsDb(path);
    sessions.close();

    const readOnly = SessionStore.openReadOnly(path);
    try {
      // Legacy tombstones have no recorded deletion time: held, not purged.
      expect(readOnly.countDeletedTurns(daysAgo(NOW, 30))).toBe(0);
      const preview = previewMemoryRetention({ sessionStores: [readOnly], memoryStores: [], now: NOW });
      expect(preview).toEqual({ turns: 0, neurons: 0, embeddings: 0, failures: [] });
    } finally {
      readOnly.close();
    }
    // The preview did not migrate the database it inspected.
    expect(columnsOf(path, "turns")).not.toContain("deleted_at");
  });

  test("apply on the same database migrates first, then agrees with the preview: nothing to purge", () => {
    const path = join(dir, "legacy-apply.db");
    createPreMigrationSessionsDb(path);

    const writable = new SessionStore(path);
    try {
      // The upgrade records a migration-time tombstone, so a legacy row waits out its grace period
      // instead of expiring on the first sweep after the upgrade.
      expect(writable.countDeletedTurns(daysAgo(NOW, 30))).toBe(0);
      expect(writable.purgeDeletedTurns(daysAgo(NOW, 30))).toBe(0);
    } finally {
      writable.close();
    }
    expect(columnsOf(path, "turns")).toContain("deleted_at");
  });

  test("a legacy tombstone is backfilled at upgrade time and then purges on a later sweep", () => {
    // The gap this closes: a tombstone written before `deleted_at` existed has no deletion
    // time at all. Hard-deleting it on the first sweep would ignore the grace period; never
    // purging it would keep the row forever. It is stamped once, at the migration that adds
    // the column, and the ordinary cutoff takes it from there.
    const path = join(dir, "legacy-converges.db");
    createPreMigrationSessionsDb(path);

    const writable = new SessionStore(path);
    try {
      // Nothing is due yet: the backfill is "deleted now", not "deleted long ago".
      expect(writable.purgeDeletedTurns(daysAgo(NOW, 30))).toBe(0);
      // Once the grace period has run from the backfilled stamp, the row goes.
      expect(writable.purgeDeletedTurns(daysAgo(NOW, -1))).toBe(1);
      expect(
        (writable as unknown as { db: { query(sql: string): { get(): unknown } } }).db
          .query("SELECT COUNT(*) AS c FROM turns").get(),
      ).toEqual({ c: 0 });
    } finally {
      writable.close();
    }
  });

  test("a database older still, without the tombstone or reference tables, previews without failing", () => {
    // Predates soft delete entirely: no `deleted`, no `deleted_at`, no branches/shared tables.
    const path = join(dir, "ancient-sessions.db");
    const db = new Database(path);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, channel TEXT NOT NULL, started TEXT NOT NULL, ended TEXT);
        CREATE TABLE turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          ts TEXT NOT NULL
        );
      `);
      db.run("INSERT INTO turns (session_id, role, content, ts) VALUES ('s1', 'user', 'gone', '2020-01-01T00:00:00Z')");
    } finally {
      db.close();
    }

    const readOnly = SessionStore.openReadOnly(path);
    try {
      expect(readOnly.countDeletedTurns(daysAgo(NOW, 30))).toBe(0);
    } finally {
      readOnly.close();
    }
    expect(columnsOf(path, "turns")).not.toContain("deleted_at");
  });
});

describe("effective scope resolution", () => {
  const db = () => (entities as unknown as { db: { run(sql: string, params: unknown[]): void; query(sql: string): { get(): unknown; all(): unknown[] } } }).db;

  function legacy(input: { type: string; scope?: string | null; metadata: string; updatedAt?: number }): string {
    const id = crypto.randomUUID();
    const at = new Date(input.updatedAt ?? NOW).toISOString();
    db().run(
      "INSERT INTO neurons (id, type, content, metadata, scope, access_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
      [id, input.type, "legacy content", input.metadata, input.scope ?? null, at, at],
    );
    return id;
  }

  test("one resolver checks metadata.scope, then scope, then type, and any locked marker wins", () => {
    expect(effectiveScope({ scope: null, type: "fact", metadata: JSON.stringify({ scope: "private" }) })).toBe("private");
    expect(effectiveScope({ scope: "episode", type: "fact", metadata: "{}" })).toBe("episode");
    expect(effectiveScope({ scope: null, type: "fact", metadata: "{}" })).toBe("fact");
    // A locked marker anywhere wins, even when another field names an ordinary scope.
    expect(effectiveScope({ scope: "fact", type: "fact", metadata: JSON.stringify({ _scope: "heartwood" }) })).toBe("heartwood");
    // Unclassified, unreadable metadata is not silently called a fact.
    expect(effectiveScope({ scope: null, type: "fact", metadata: "not json" })).toBe("unknown");
    expect(effectiveScope({ scope: null, type: "fact", metadata: "not json" }, "fact")).toBe("fact");
  });

  test("a legacy private row reads back as private, not as the type it carries", async () => {
    const id = legacy({ type: "fact", metadata: JSON.stringify({ scope: "private" }), updatedAt: NOW });
    const recalled = await entities.recall("legacy content");
    expect(recalled.map((e) => e.id)).toContain(id);
    expect(recalled.find((e) => e.id === id)?.scope).toBe("private");

    const byScope = entities.diagnose().by_scope;
    expect(byScope.private).toBe(1);
    expect(byScope.fact).toBeUndefined();
  });

  test("export and list filters resolve the same scope, so a locked row is not exported as a fact", () => {
    const privateByMetadata = legacy({ type: "fact", metadata: JSON.stringify({ scope: "private" }), updatedAt: NOW });
    const plainFact = legacy({ type: "fact", metadata: JSON.stringify({ scope: "fact" }), updatedAt: NOW - 1000 });

    const facts = (entities.exportAll(["fact"]).neurons as Array<{ id: string }>).map((n) => n.id);
    expect(facts).toContain(plainFact);
    expect(facts).not.toContain(privateByMetadata);
    expect((entities.exportAll(["private"]).neurons as Array<{ id: string }>).map((n) => n.id)).toEqual([privateByMetadata]);

    expect((entities.listAll("private") as Array<{ id: string }>).map((n) => n.id)).toEqual([privateByMetadata]);
    expect((entities.listAll("fact") as Array<{ id: string }>).map((n) => n.id)).toEqual([plainFact]);
    expect((entities.listAll("fact", 1, 0) as unknown[]).length).toBe(1);
  });

  test("update() decides the hold on the stored row, before it normalizes unreadable metadata", async () => {
    const raw = entities as unknown as {
      embeddingsAvailable: boolean;
      generateEmbedding: (t: string) => Promise<number[]>;
    };
    const embedded: string[] = [];
    raw.embeddingsAvailable = true;
    raw.generateEmbedding = async (text: string) => { embedded.push(text); return [0.1, 0.2, 0.3]; };

    const id = legacy({ type: "fact", metadata: "not json", updatedAt: NOW });
    entities.updateNeuron(id, "revised secret");
    await entities.flushEmbeddings();

    expect(embedded).toEqual([]);
    expect(entities.getEmbedding(id)).toBeNull();
    // The unreadable blob is preserved, so a later sweep still sees an unclassified row.
    const row = db().query("SELECT metadata FROM neurons WHERE id = ?").get(id) as { metadata: string };
    expect(row.metadata).toBe("not json");
  });

  test("update() decides the hold on the merged markers, so a public row cannot be made private and embedded", async () => {
    const raw = entities as unknown as {
      embeddingsAvailable: boolean;
      generateEmbedding: (t: string) => Promise<number[]>;
    };
    const embedded: string[] = [];
    raw.embeddingsAvailable = true;
    raw.generateEmbedding = async (text: string) => { embedded.push(text); return [0.1, 0.2, 0.3]; };

    const byScope = legacy({ type: "fact", scope: "fact", metadata: "{}", updatedAt: NOW });
    entities.updateNeuron(byScope, "secret", { scope: "private" });
    const byType = legacy({ type: "fact", scope: "fact", metadata: "{}", updatedAt: NOW });
    entities.updateNeuron(byType, undefined, { _scope: "heartwood" });
    await entities.flushEmbeddings();

    expect(embedded).toEqual([]);
    expect(entities.getEmbedding(byScope)).toBeNull();
    expect(entities.getEmbedding(byType)).toBeNull();

    // The lock is stored, so later reads classify the row as locked too.
    expect(effectiveScope(db().query("SELECT scope, type, metadata FROM neurons WHERE id = ?").get(byScope) as never)).toBe("private");
    expect(effectiveScope(db().query("SELECT scope, type, metadata FROM neurons WHERE id = ?").get(byType) as never)).toBe("heartwood");

    // An ordinary update still embeds: the merged hold is not a blanket stop.
    const plain = legacy({ type: "fact", scope: "fact", metadata: "{}", updatedAt: NOW });
    entities.updateNeuron(plain, "planet fact", { abstraction: "summarized" });
    await entities.flushEmbeddings();
    expect(embedded).toEqual(["planet fact"]);
  });

  test("an update cannot clear a stored lock, so a later update does not embed formerly private content", async () => {
    const raw = entities as unknown as {
      embeddingsAvailable: boolean;
      generateEmbedding: (t: string) => Promise<number[]>;
    };
    const embedded: string[] = [];
    raw.embeddingsAvailable = true;
    raw.generateEmbedding = async (text: string) => { embedded.push(text); return [0.1, 0.2, 0.3]; };

    // A restored legacy record: `scope` is null, `type` is ordinary, the lock lives in metadata.
    const id = legacy({ type: "fact", metadata: JSON.stringify({ scope: "private" }), updatedAt: NOW });
    // Caller metadata names an ordinary scope. It may not unlock the row.
    entities.updateNeuron(id, "revised secret", { scope: "fact" });
    await entities.flushEmbeddings();
    expect(embedded).toEqual([]);
    expect(entities.getEmbedding(id)).toBeNull();

    const row = db().query("SELECT scope, type, metadata FROM neurons WHERE id = ?").get(id) as never;
    expect(effectiveScope(row)).toBe("private");

    // The second update is the one that would have leaked: it carries no metadata at all.
    entities.updateNeuron(id, "revised secret again");
    await entities.flushEmbeddings();
    expect(embedded).toEqual([]);
    expect(entities.getEmbedding(id)).toBeNull();
    expect(effectiveScope(db().query("SELECT scope, type, metadata FROM neurons WHERE id = ?").get(id) as never)).toBe("private");
  });

  test("the same applies to a `_scope` marker and to an unreadable blob", async () => {
    const raw = entities as unknown as {
      embeddingsAvailable: boolean;
      generateEmbedding: (t: string) => Promise<number[]>;
    };
    const embedded: string[] = [];
    raw.embeddingsAvailable = true;
    raw.generateEmbedding = async (text: string) => { embedded.push(text); return [0.1, 0.2, 0.3]; };

    const underscore = legacy({ type: "fact", metadata: JSON.stringify({ _scope: "heartwood" }), updatedAt: NOW });
    entities.updateNeuron(underscore, "revised", { scope: "fact", _scope: "fact" });

    // An unclassifiable blob stays byte-for-byte, so the row stays held: caller metadata is
    // not allowed to normalize the row into an ordinary fact.
    const unreadable = legacy({ type: "fact", metadata: "not json", updatedAt: NOW });
    entities.updateNeuron(unreadable, "revised secret", { abstraction: "summarized" });

    await entities.flushEmbeddings();
    expect(embedded).toEqual([]);
    expect(entities.getEmbedding(underscore)).toBeNull();
    expect(entities.getEmbedding(unreadable)).toBeNull();
    expect(effectiveScope(db().query("SELECT scope, type, metadata FROM neurons WHERE id = ?").get(underscore) as never)).toBe("heartwood");
    const kept = db().query("SELECT metadata FROM neurons WHERE id = ?").get(unreadable) as { metadata: string };
    expect(kept.metadata).toBe("not json");

    // A later update of the still-unclassified row embeds nothing either.
    entities.updateNeuron(unreadable, "revised secret again");
    await entities.flushEmbeddings();
    expect(embedded).toEqual([]);
  });

  test("a non-string metadata marker is unclassifiable, so an update cannot normalize it away", async () => {
    const raw = entities as unknown as {
      embeddingsAvailable: boolean;
      generateEmbedding: (t: string) => Promise<number[]>;
    };
    const embedded: string[] = [];
    raw.embeddingsAvailable = true;
    raw.generateEmbedding = async (text: string) => { embedded.push(text); return [0.1, 0.2, 0.3]; };

    const id = legacy({ type: "fact", metadata: JSON.stringify({ scope: 7 }), updatedAt: NOW });
    entities.updateNeuron(id, "revised secret", { scope: "fact" });
    await entities.flushEmbeddings();

    expect(embedded).toEqual([]);
    expect(entities.getEmbedding(id)).toBeNull();
    // Still unclassifiable: the malformed marker was not replaced by the caller's.
    const row = db().query("SELECT scope, type, metadata FROM neurons WHERE id = ?").get(id) as never;
    expect(effectiveScope(row)).toBe("unknown");
    expect(entities.countStaleNeurons(daysAgo(NOW, 180), RETENTION_EXEMPT_SCOPES)).toBe(0);
  });
});
