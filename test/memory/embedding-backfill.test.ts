import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { AnimaEntityStore } from "../../src/memory/anima-entity-store";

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
});
