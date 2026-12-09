import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import {
  DEFAULT_RETENTION,
  RETENTION_EXEMPT_SCOPES,
  daysAgo,
  runMemoryRetention,
} from "../../src/memory/retention";
import { SessionStore } from "../../src/memory/session-store";
import { NO_EGRESS_SCOPES, mayLeaveMachine } from "../../src/memory/embedding-policy";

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

/** Backdate a turn so a retention cutoff can reach it. */
function backdateTurn(turnId: number, ms: number): void {
  const db = (sessions as unknown as { db: { run(sql: string, params: unknown[]): void } }).db;
  db.run("UPDATE turns SET ts = ? WHERE id = ?", [new Date(ms).toISOString(), turnId]);
}

function softDelete(turnId: number): void {
  const db = (sessions as unknown as { db: { run(sql: string, params: unknown[]): void } }).db;
  db.run("UPDATE turns SET deleted = 1 WHERE id = ?", [turnId]);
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
    softDelete(old.id);
    backdateTurn(recent.id, NOW - 60_000);
    softDelete(recent.id);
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
    softDelete(turn.id);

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
      softDelete(id);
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
    softDelete(turn.id);
    const stale = entities.addNeuron("fact", "stale fact");
    backdateNeuron(stale, NOW - 400 * 86_400_000);

    const report = await runMemoryRetention({
      sessionStores: [sessions],
      memoryStores: [entities],
      now: NOW,
    });

    expect(report).toEqual({ turns: 1, neurons: 1, embeddings: 0 });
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
