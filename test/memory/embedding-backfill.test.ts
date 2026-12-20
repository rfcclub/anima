import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Database } from "bun:sqlite";
import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import { runMemoryRetention } from "../../src/memory/retention";

let dir: string;
let store: AnimaEntityStore;

interface EmbeddingDouble {
  embeddingsAvailable: boolean;
  generateEmbedding: (text: string) => Promise<number[]>;
}

function withEmbeddings(target: AnimaEntityStore): EmbeddingDouble {
  return target as unknown as EmbeddingDouble;
}

beforeEach(async () => {
  dir = join(tmpdir(), `anima-backfill-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  store = new AnimaEntityStore(join(dir, "entity.db"));
  await store.initialize();
});

afterEach(() => {
  try { store.close(); } catch { /* already closed */ }
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("embedding backfill", () => {
  test("backfillEmbeddings embeds neurons whose write-time embedding failed", async () => {
    const double = withEmbeddings(store);
    double.embeddingsAvailable = true;
    let calls = 0;
    double.generateEmbedding = async () => {
      calls++;
      if (calls === 1) throw new Error("rate limited");
      return [0.1, 0.2, 0.3];
    };

    const id = store.addNeuron("fact", "an insight worth searching");
    await store.flushEmbeddings();

    // The first attempt failed and left no embedding: without a backfill the
    // neuron would be permanently invisible to vector search.
    expect(store.getEmbedding(id)).toBeNull();

    double.generateEmbedding = async () => [0.4, 0.5, 0.6];
    const filled = await store.backfillEmbeddings();

    expect(filled).toEqual([id]);
    expect(store.getEmbedding(id)).not.toBeNull();
  });

  test("backfillEmbeddings leaves neurons that already have an embedding alone", async () => {
    const double = withEmbeddings(store);
    double.embeddingsAvailable = true;
    double.generateEmbedding = async () => [1, 0, 0];

    const id = store.addNeuron("fact", "already embedded");
    await store.flushEmbeddings();
    expect(store.getEmbedding(id)).not.toBeNull();

    let calls = 0;
    double.generateEmbedding = async () => { calls++; return [0, 1, 0]; };
    expect(await store.backfillEmbeddings()).toEqual([]);
    expect(calls).toBe(0);
  });

  test("backfillEmbeddings is a no-op when embeddings are unavailable", async () => {
    const id = store.addNeuron("fact", "no key configured");
    expect(await store.backfillEmbeddings()).toEqual([]);
    expect(store.getEmbedding(id)).toBeNull();
  });
});

describe("backfill survives a provider failure on one neuron", () => {
  test("a transient failure does not abort the pass and is reported", async () => {
    const double = withEmbeddings(store);
    double.embeddingsAvailable = false;

    const firstId = store.addNeuron("fact", "a neuron the provider will refuse");
    const secondId = store.addNeuron("fact", "a neuron the provider will accept");

    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    try {
      double.embeddingsAvailable = true;
      double.generateEmbedding = async (text: string) => {
        if (text.includes("refuse")) throw new Error("rate limited");
        return [0.7, 0.8, 0.9];
      };

      // One failed call must not abandon the rest of the pass: the second
      // neuron would otherwise stay unreachable by vector search forever.
      const filled = await store.backfillEmbeddings();

      expect(filled).toEqual([secondId]);
      expect(store.getEmbedding(firstId)).toBeNull();
      expect(store.getEmbedding(secondId)).not.toBeNull();
      expect(errors.some((line) => line.includes(firstId))).toBe(true);
    } finally {
      console.error = original;
    }
  });

  test("unreadable metadata and confidentiality flags stay held on write, backfill, update, and retention (#1113)", async () => {
    const double = withEmbeddings(store);
    const sent: string[] = [];
    double.embeddingsAvailable = true;
    double.generateEmbedding = async (text: string) => {
      sent.push(text);
      return [0.1, 0.2, 0.3];
    };

    const db = new Database(join(dir, "entity.db"));
    const corruptId = crypto.randomUUID();
    const now = new Date().toISOString();
    try {
      db.query(
        "INSERT INTO neurons (id, type, content, scope, metadata, access_count, created_at, updated_at) VALUES (?,?,?,?,?,0,?,?)",
      ).run(corruptId, "fact", "unclassified corrupt note", null, "{not json", now, now);
    } finally {
      db.close();
    }

    // Write-time remember with confidentiality boolean must stay local.
    const confidentialEntry = await store.remember({
      content: "therapy notes",
      scope: "fact",
      tags: [],
      confidence: 0.9,
      source: "t",
      metadata: { confidential: true },
    });
    const noEgressEntry = await store.remember({
      content: "locked secret",
      scope: "fact",
      tags: [],
      confidence: 0.9,
      source: "t",
      metadata: { no_egress: true },
    });
    await store.flushEmbeddings();
    expect(sent).toEqual([]);

    // Updating content or trying to flip confidential:false must still hold the row.
    store.updateNeuron(confidentialEntry.id, "updated therapy notes", { confidential: false });
    await store.flushEmbeddings();
    expect(sent).toEqual([]);
    expect(store.getNeuron(confidentialEntry.id)?.content).toBe("updated therapy notes");
    expect(store.getNeuron(confidentialEntry.id)?.metadata.confidential).toBe(true);

    // Hourly backfill must skip both the unreadable blob and confidential rows.
    const filled = await store.backfillEmbeddings();
    expect(filled).toEqual([]);
    expect(sent).toEqual([]);
    expect(store.getEmbedding(corruptId)).toBeNull();
    expect(store.getEmbedding(confidentialEntry.id)).toBeNull();
    expect(store.getEmbedding(noEgressEntry.id)).toBeNull();

    // Retention sweep finds no leaked embeddings to delete.
    const report = await runMemoryRetention({ sessionStores: [], memoryStores: [store], now: Date.now() });
    expect(report.embeddings).toBe(0);
  });
});
