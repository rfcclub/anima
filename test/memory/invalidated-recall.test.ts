import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import { DedicatedEpisodicStore } from "../../src/memory/dedicated-episodic-store";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = join(tmpdir(), `invalidated-recall-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  dbPath = join(dir, "store.db");
});

afterEach(() => {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("AnimaEntityStore: invalidated rows", () => {
  let store: AnimaEntityStore;

  async function seed() {
    store = new AnimaEntityStore(dbPath);
    await store.initialize();
    const bad = await store.remember({ content: "zebra zebra zebra zebra stale advice", scope: "fact", tags: [], source: "bad-source", confidence: 0.9 });
    const good = await store.remember({ content: "zebra valid advice", scope: "fact", tags: [], source: "good-source", confidence: 0.7 });
    store.invalidateBySource("bad-source");
    store.close();
    store = new AnimaEntityStore(dbPath);
    await store.initialize();
    return { bad, good };
  }

  afterEach(() => {
    try {
      store.close();
    } catch {
      // already closed
    }
  });

  test("default recall skips the invalidated row and a valid one fills topK", async () => {
    const { bad, good } = await seed();
    const ids = (await store.recall("zebra", { topK: 1 })).map((e) => e.id);
    expect(ids).toEqual([good.id]);
    expect(ids).not.toContain(bad.id);
  });

  test("explicit minConfidence=0 returns it; a positive threshold still filters", async () => {
    const { bad, good } = await seed();
    const all = (await store.recall("zebra", { minConfidence: 0 })).map((e) => e.id);
    expect(all).toContain(bad.id);
    expect(all).toContain(good.id);
    const high = (await store.recall("zebra", { minConfidence: 0.5 })).map((e) => e.id);
    expect(high).toEqual([good.id]);
  });

  test("bootstrap skips the invalidated row", async () => {
    const { bad, good } = await seed();
    const ids = (await store.bootstrap({ maxEntries: 5 })).map((e) => e.id);
    expect(ids).toContain(good.id);
    expect(ids).not.toContain(bad.id);
  });

  test("vector leg drops the invalidated candidate (injected embeddings)", async () => {
    store = new AnimaEntityStore(dbPath);
    await store.initialize();
    const bad = store.addNeuron("fact", "alpha");
    const good = store.addNeuron("fact", "beta");
    const internals = store as unknown as {
      db: { run: (sql: string, params: unknown[]) => unknown };
      embeddingsAvailable: boolean;
      generateEmbedding: (text: string) => Promise<number[]>;
    };
    const model = "models/gemini-embedding-2";
    const put = (id: string, v: number[]) =>
      internals.db.run(
        "INSERT OR REPLACE INTO embeddings (neuron_id, embedding, model) VALUES (?, ?, ?)",
        [id, Buffer.from(new Float32Array(v).buffer), model],
      );
    put(bad, [1, 0]);
    put(good, [0.6, 0.8]);
    internals.db.run("UPDATE neurons SET confidence = 0 WHERE id = ?", [bad]);
    internals.embeddingsAvailable = true;
    internals.generateEmbedding = async () => [1, 0];
    const def = (await store.search("nomatch", 1, {})).map((r) => r.neuron.id);
    expect(def).toEqual([good]);
    const explicit = (await store.search("nomatch", 1, { minConfidence: 0 })).map((r) => r.neuron.id);
    expect(explicit).toEqual([bad]);
  });
});

describe("DedicatedEpisodicStore: invalidated rows", () => {
  test("default recall and bootstrap skip them; minConfidence=0 returns them", async () => {
    let store = new DedicatedEpisodicStore({ dbPath, agentName: "fixture-agent" });
    const base = { scope: "observation" as const, tags: [] as string[] };
    const bad = await store.remember({ ...base, content: "zebra zebra stale", source: "bad-source", confidence: 0.9 });
    const good = await store.remember({ ...base, content: "zebra valid", source: "good-source", confidence: 0.5 });
    store.invalidateBySource("bad-source");
    store.close();
    store = new DedicatedEpisodicStore({ dbPath, agentName: "fixture-agent" });
    try {
      expect((await store.recall("zebra", { topK: 1 })).map((e) => e.id)).toEqual([good.id]);
      expect((await store.bootstrap({ maxEntries: 5 })).map((e) => e.id)).toEqual([good.id]);
      const all = (await store.recall("zebra", { minConfidence: 0 })).map((e) => e.id);
      expect(all).toContain(bad.id);
      expect(await store.recall("zebra", { minConfidence: 0.6 })).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
