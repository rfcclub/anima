import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import { embeddingEgressDecision } from "../../src/memory/embedding-egress";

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
  dir = join(tmpdir(), `anima-egress-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  store = new AnimaEntityStore(join(dir, "entity.db"));
  await store.initialize();
});

afterEach(() => {
  try { store.close(); } catch { /* already closed */ }
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("embedding egress decision", () => {
  test("a locked scope column is not eligible for unattended embedding", () => {
    for (const scope of ["private", "identity", "heartwood"]) {
      expect(embeddingEgressDecision({ scope }).eligible).toBe(false);
    }
  });

  test("a locked scope marker in legacy metadata is not eligible", () => {
    expect(embeddingEgressDecision({ scope: null, metadata: { _scope: "private" } }).eligible).toBe(false);
    expect(embeddingEgressDecision({ scope: null, type: "identity" }).eligible).toBe(false);
    expect(embeddingEgressDecision({ scope: "fact", metadata: { scope: "heartwood" } }).eligible).toBe(false);
  });

  test("an explicit confidentiality marker is not eligible", () => {
    expect(embeddingEgressDecision({ scope: "fact", metadata: { confidential: true } }).eligible).toBe(false);
    expect(embeddingEgressDecision({ scope: "fact", metadata: { private: true } }).eligible).toBe(false);
    expect(embeddingEgressDecision({ scope: "fact", metadata: { locked: true } }).eligible).toBe(false);
    expect(embeddingEgressDecision({ scope: "fact", metadata: { no_egress: true } }).eligible).toBe(false);
  });

  test("an unreadable metadata string is not eligible", () => {
    expect(embeddingEgressDecision({ scope: null, type: "fact", metadata: "{not json" })).toEqual({
      eligible: false,
      reason: "metadata:unreadable",
    });
  });

  test("an ordinary writable scope is eligible", () => {
    expect(embeddingEgressDecision({ scope: "fact", metadata: {} }).eligible).toBe(true);
    expect(embeddingEgressDecision({ scope: null, type: "fact", metadata: {} }).eligible).toBe(true);
  });
});

describe("backfill keeps locked neurons off the provider", () => {
  test("backfillEmbeddings never sends a locked-scope neuron to the provider", async () => {
    // Write-time embedding is off, so every neuron below is an unembedded
    // historical record: exactly the population the hourly job would send.
    const double = withEmbeddings(store);
    double.embeddingsAvailable = false;

    const publicId = store.addNeuron("fact", "the pacing lever is public knowledge");
    store.addNeuronRecord({
      type: "private",
      scope: "private",
      content: "a private diary entry",
      tags: [],
      source: "diary",
      confidence: 0.9,
      metadata: {},
    });
    // Legacy row: the scope lives only in the metadata marker, not the column.
    const legacyId = store.addNeuron("fact", "a legacy heartwood note", { _scope: "heartwood" });

    const sent: string[] = [];
    double.embeddingsAvailable = true;
    double.generateEmbedding = async (text: string) => {
      sent.push(text);
      return [0.1, 0.2, 0.3];
    };

    const filled = await store.backfillEmbeddings();

    expect(sent).toEqual(["the pacing lever is public knowledge"]);
    expect(filled).toEqual([publicId]);
    expect(store.getEmbedding(publicId)).not.toBeNull();
    expect(store.getEmbedding(legacyId)).toBeNull();
  });
});

describe("backfill paging", () => {
  test("a long run of ineligible rows does not starve a later eligible one", async () => {
    const double = withEmbeddings(store);
    double.embeddingsAvailable = false;

    // More locked rows than one scan batch, all older than the eligible one.
    for (let i = 0; i < 150; i++) {
      store.addNeuronRecord({
        type: "private",
        scope: "private",
        content: `private note ${i}`,
        tags: [],
        source: "diary",
        confidence: 0.9,
        metadata: {},
        createdAt: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
      });
    }
    const publicId = store.addNeuronRecord({
      type: "fact",
      scope: "fact",
      content: "the one public memory",
      tags: [],
      source: "log",
      confidence: 0.9,
      metadata: {},
      createdAt: "2026-02-01T00:00:00.000Z",
    });

    const sent: string[] = [];
    double.embeddingsAvailable = true;
    double.generateEmbedding = async (text: string) => { sent.push(text); return [1, 1, 1]; };

    expect(await store.backfillEmbeddings()).toEqual([publicId]);
    expect(sent).toEqual(["the one public memory"]);
  });
});
