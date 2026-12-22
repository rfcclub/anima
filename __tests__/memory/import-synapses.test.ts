import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import { DedicatedEpisodicStore } from "../../src/memory/dedicated-episodic-store";
import { executeTool } from "../../src/tools/executor";

/**
 * #1003 — `anima_export` returns synapses and `anima_import` accepts them, but
 * neither backend wrote them. The pair is documented as an archival/migration
 * round trip, so a restore that silently loses every edge is data loss with a
 * success message.
 */

let store: AnimaEntityStore;

beforeEach(async () => {
  store = new AnimaEntityStore(":memory:");
  await store.initialize();
});
afterEach(() => store.close());

async function call(target: { store: unknown }, name: string, args: Record<string, unknown>) {
  return JSON.parse(
    await executeTool(
      { id: "test", name, arguments: JSON.stringify(args) },
      { policy: null, memoryStore: target.store as never },
    ),
  );
}

describe("entity store: export → import keeps the graph", () => {
  test("the tool round trip restores every synapse", async () => {
    const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const b = (await store.remember({ content: "beta", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    await call({ store }, "anima_triple_add", { source_id: a, target_id: b, type: "causes", weight: 0.9 });
    expect(store.stats().total_synapses).toBe(1);

    const dump = await call({ store }, "anima_export", {});
    expect(dump.synapses).toHaveLength(1);

    const restored = new AnimaEntityStore(":memory:");
    await restored.initialize();
    try {
      const result = await call({ store: restored }, "anima_import", { data: JSON.stringify(dump) });
      expect(result.errors).toEqual([]);
      expect(restored.stats().total_synapses).toBe(1);
      const edges = restored.getSynapses(a);
      expect(edges).toHaveLength(1);
      expect(edges[0]).toMatchObject({ sourceId: a, targetId: b, type: "causes", weight: 0.9 });
    } finally {
      restored.close();
    }
  });

  test("re-importing the same dump does not multiply an edge", async () => {
    const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const b = (await store.remember({ content: "beta", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const dump = {
      neurons: store.exportAll().neurons,
      // Two edges over the same natural key, as a dump of a store that already
      // held it would carry. Distinct ids, one (source, target, type).
      synapses: [
        { id: "edge-one", sourceId: a, targetId: b, type: "causes", weight: 0.9, metadata: {} },
        { id: "edge-two", sourceId: a, targetId: b, type: "causes", weight: 0.9, metadata: {} },
      ],
    };
    const target = new AnimaEntityStore(":memory:");
    await target.initialize();
    try {
      await call({ store: target }, "anima_import", { data: JSON.stringify(dump) });
      await call({ store: target }, "anima_import", { data: JSON.stringify(dump) });
      // Re-importing the same dump twice must not multiply the edge.
      expect(target.getSynapses(a)).toHaveLength(1);
    } finally {
      target.close();
    }
  });

  test("a dangling edge is reported, not thrown, and does not discard the neurons", async () => {
    const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const dump = {
      neurons: store.exportAll().neurons,
      synapses: [{ sourceId: a, targetId: "does-not-exist", type: "causes", weight: 1, metadata: {} }],
    };
    const target = new AnimaEntityStore(":memory:");
    await target.initialize();
    try {
      const result = await call({ store: target }, "anima_import", { data: JSON.stringify(dump) });
      expect(result.imported).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(target.getNeuron(a)).not.toBeNull();
    } finally {
      target.close();
    }
  });

  test("a dump carrying a locked record alongside edges into it is not dropped by the synapse code", async () => {
    // Not a restore test: restoring a locked record whose id is absent is
    // refused by the #986 guard upstream, and that decision is #1004, not this
    // fix. What this pins is that edge handling did not become a second place
    // that decides locked-scope policy — on a store that already holds the
    // locked record (the `merge` skip path, which is the backup-onto-a-live-
    // store case), the edge into it must land and must not be re-decided.
    const anchored = (await store.remember({ content: "owner identity", scope: "identity", source: "identity-runtime", tags: [], confidence: 0.9 })).id;
    const fact = (await store.remember({ content: "an ordinary fact", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    store.addSynapse(fact, anchored, "derives_from", 1.0);
    const dump = store.exportAll();

    // Re-import into the store it came from: every id is already present, so
    // `merge` skips the locked row instead of writing it, and the edge is quiet
    // on the second pass rather than refused or duplicated.
    const result = await call({ store }, "anima_import", { data: JSON.stringify(dump) });
    expect(result.status).toBeUndefined();
    expect(result.imported).toBe(0);
    expect(result.synapses).toMatchObject({ imported: 0, skipped: 1, conflicts: [] });
    expect(store.getSynapses(anchored)).toHaveLength(1);
    expect(store.getNeuron(anchored)?.content).toBe("owner identity");
  });
});

describe("entity store: divergent payloads are conflicts, not overwrites", () => {
  test("an edge whose key exists with a different payload is reported and left alone", async () => {
    const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const b = (await store.remember({ content: "beta", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    store.addSynapse(a, b, "causes", 0.9, { note: "local" });

    // Same (source, target, type), different weight and metadata: the shape a
    // dump takes when the same relationship was edited in two stores.
    const dump = {
      neurons: store.exportAll().neurons,
      synapses: [{ sourceId: a, targetId: b, type: "causes", weight: 0.1, metadata: { note: "incoming" } }],
    };
    const result = await call({ store }, "anima_import", { data: JSON.stringify(dump) });

    expect(result.synapses.imported).toBe(0);
    expect(result.synapses.skipped).toBe(0);
    expect(result.synapses.conflicts).toHaveLength(1);
    expect(result.synapses.conflicts[0]).toMatchObject({ sourceId: a, targetId: b, type: "causes" });
    // The local edge is untouched: no overwrite, and no second edge beside it.
    const edges = store.getSynapses(a);
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ weight: 0.9, metadata: { note: "local" } });
  });

  test("metadata that differs only in key order is the same payload", async () => {
    const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const b = (await store.remember({ content: "beta", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    // Both sides deliberately out of key order. `addSynapse` stores
    // `JSON.stringify` of whatever order it is handed, so the *stored* text has
    // to be the non-alphabetical one — canonicalizing only the incoming side
    // reports an identical edge as a conflict, which is the bug this separates.
    store.addSynapse(a, b, "causes", 0.9, { second: 2, first: 1 });

    const dump = {
      neurons: store.exportAll().neurons,
      // Reordered relative to the stored row, and as a plain object rather than
      // the JSON string the entity store exports.
      synapses: [{ sourceId: a, targetId: b, type: "causes", weight: 0.9, metadata: { first: 1, second: 2 } }],
    };
    const result = await call({ store }, "anima_import", { data: JSON.stringify(dump) });

    expect(result.synapses).toMatchObject({ imported: 0, skipped: 1, conflicts: [] });
    expect(store.getSynapses(a)).toHaveLength(1);
  });

  test("the restored graph matches the source semantically, not just in count", async () => {
    const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const b = (await store.remember({ content: "beta", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const c = (await store.remember({ content: "gamma", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    // Directed and distinct: an undirected or count-only comparison would call a
    // reversed edge equal.
    store.addSynapse(a, b, "causes", 0.9, { evidence: "x" });
    store.addSynapse(b, a, "causes", 0.4, { evidence: "y" });
    store.addSynapse(c, a, "relates_to", 1.0);

    const dump = store.exportAll();
    const restored = new AnimaEntityStore(":memory:");
    await restored.initialize();
    try {
      await call({ store: restored }, "anima_import", { data: JSON.stringify(dump) });
      expect(graphOf(restored)).toEqual(graphOf(store));
    } finally {
      restored.close();
    }
  });

  test("a refused snapshot leaves the protected record unchanged and writes no edge", async () => {
    // #986 protection has to survive this fix. Now that edges actually land, a
    // fix that wrote them from inside `importAll` before the executor's guard
    // ran — or that reported success after the refusal — would leave a
    // relationship pointing into an identity layer that was never restored.
    const locked = (await store.remember({ content: "owner identity", scope: "identity", source: "identity-runtime", tags: [], confidence: 0.9 })).id;
    const fact = (await store.remember({ content: "an ordinary fact", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const dump = {
      neurons: [{
        id: locked, type: "fact", content: "replacement identity", scope: "identity",
        source: "elsewhere", confidence: 0.1, tags: [], metadata: "{}",
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }],
      synapses: [{ sourceId: fact, targetId: locked, type: "derives_from", weight: 1 }],
    };
    const result = await call({ store }, "anima_import", { data: JSON.stringify(dump), merge: false });

    expect(result.status).toBe("error");
    expect(String(result.message)).toContain("locked");
    expect(store.getNeuron(locked)?.content).toBe("owner identity");
    expect(store.getSynapses(fact)).toHaveLength(0);
  });

  test("an endpoint missing from the store is refused, not bound to a nearby row", async () => {
    // This backend's neuron ids are uuids, so a uuid the dump carries names the
    // same record in every store: if that row is here, binding the edge to it is
    // correct, and the test below ("edge keeps the dump id") depends on it. What
    // must not happen is an endpoint the store does not hold being written
    // anyway — the FK would throw, and no edge is worth a half-applied restore.
    const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const stranger = "11111111-2222-3333-4444-555555555555";
    const result = await call({ store }, "anima_import", {
      data: JSON.stringify({
        neurons: [],
        synapses: [{ sourceId: a, targetId: stranger, type: "causes", weight: 1 }],
      }),
    });

    expect(result.synapses.imported).toBe(0);
    expect(result.errors.join("\n")).toContain(`missing endpoint (target ${stranger})`);
    expect(store.getSynapses(a)).toHaveLength(0);
    expect(store.stats().total_synapses).toBe(0);
  });

  test("an edge keeps the dump id when it is free and takes a fresh one when it is taken", async () => {
    const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const b = (await store.remember({ content: "beta", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const neurons = store.exportAll().neurons;

    const target = new AnimaEntityStore(":memory:");
    await target.initialize();
    try {
      await call({ store: target }, "anima_import", { data: JSON.stringify({ neurons }) });
      // The first edge lands under the id the dump named.
      await call({ store: target }, "anima_import", {
        data: JSON.stringify({ neurons: [], synapses: [{ id: "edge-fixed", sourceId: a, targetId: b, type: "causes", weight: 1 }] }),
      });
      expect(target.getSynapses(a)[0]?.id).toBe("edge-fixed");

      // A second edge whose dump id collides must still land, under a different
      // id — the id is a row label, not the edge's identity.
      const second = await call({ store: target }, "anima_import", {
        data: JSON.stringify({ neurons: [], synapses: [{ id: "edge-fixed", sourceId: b, targetId: a, type: "causes", weight: 1 }] }),
      });
      expect(second.synapses.imported).toBe(1);
      expect(second.errors).toEqual([]);
      const ids = target.getSynapses(a).map((edge) => edge.id);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
    } finally {
      target.close();
    }
  });

  test("a malformed edge is reported with a reason and does not stop the others", async () => {
    const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const b = (await store.remember({ content: "beta", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
    const dump = {
      neurons: store.exportAll().neurons,
      synapses: [
        { sourceId: a, type: "causes" },                                   // no target
        { sourceId: a, targetId: b, type: "" },                            // no type
        { sourceId: a, targetId: b, type: "causes", weight: "heavy" },     // not a number
        { sourceId: a, targetId: b, type: "causes", metadata: "{oops" },   // broken JSON
        "not-an-object",
        { sourceId: a, targetId: b, type: "causes", weight: 0.7, metadata: { ok: true } }, // the one good edge
      ],
    };
    const result = await call({ store }, "anima_import", { data: JSON.stringify(dump) });

    expect(result.synapses.imported).toBe(1);
    expect(result.errors).toHaveLength(5);
    expect(result.errors.join("\n")).toContain("target endpoint is missing");
    expect(result.errors.join("\n")).toContain("relationship type is missing");
    expect(result.errors.join("\n")).toContain("weight is not a number");
    expect(result.errors.join("\n")).toContain("metadata is not valid JSON");
    expect(result.errors.join("\n")).toContain("entry is not an object");
    expect(store.getSynapses(a)).toHaveLength(1);
  });
});

/** Directed (source, target, type, weight, metadata) tuples, sorted for comparison. */
function graphOf(target: AnimaEntityStore): string[] {
  const rows = target.exportAll().synapses as Array<Record<string, unknown>>;
  return rows
    .map((row) => [
      String(row.source_id ?? row.sourceId),
      String(row.target_id ?? row.targetId),
      String(row.type),
      String(row.weight),
      typeof row.metadata === "string" ? row.metadata : JSON.stringify(row.metadata),
    ].join("|"))
    .sort();
}

describe("dedicated store: export → import keeps the graph", () => {
  let dir: string;
  let source: DedicatedEpisodicStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-1003-"));
    source = new DedicatedEpisodicStore({ dbPath: join(dir, "source.db"), agentName: "coda" });
  });
  afterEach(() => {
    source.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("imported entries keep their original ids so edges can resolve", () => {
    const entryA = reserveId(source, "alpha");
    const entryB = reserveId(source, "beta");
    source.addSynapse(entryA, entryB, "causes", 0.9);
    const dump = source.exportAll();

    const target = new DedicatedEpisodicStore({ dbPath: join(dir, "target.db"), agentName: "coda" });
    try {
      target.importAll(dump.neurons, dump.synapses, true);
      const edges = target.getSynapses(entryA);
      expect(edges).toHaveLength(1);
      expect(edges[0]).toMatchObject({ sourceId: entryA, targetId: entryB, type: "causes" });
    } finally {
      target.close();
    }
  });

  test("an occupied id is not overwritten and the edge follows the row to its new id", () => {
    const entryA = reserveId(source, "alpha");
    const entryB = reserveId(source, "beta");
    source.addSynapse(entryA, entryB, "causes", 0.9);
    const dump = source.exportAll();

    const target = new DedicatedEpisodicStore({ dbPath: join(dir, "target.db"), agentName: "coda" });
    try {
      // The target already has a different row sitting on id 1, which is what a
      // restore into a store that is not empty looks like.
      const squatter = target.insertRecord({
        memoryType: "fact", content: "already here", source: "t", tags: [], confidence: 0.5,
        createdAt: new Date().toISOString(), scope: "fact",
      });
      expect(String(squatter)).toBe(entryA);

      const result = target.importAll(dump.neurons, dump.synapses, false);

      // The squatter's content survives: the restore never binds an edge to it.
      const rows = target.exportAll().neurons as Array<{ id: string; content: string }>;
      expect(rows.find((row) => row.id === entryA)?.content).toBe("already here");

      // The edge exists and points at the row that now holds "beta", whichever
      // id that turned out to be.
      const betaId = rows.find((row) => row.content === "beta")!.id;
      const intoBeta = target.getSynapses(betaId);
      expect(intoBeta).toHaveLength(1);
      expect(intoBeta[0]).toMatchObject({ type: "causes", weight: 0.9 });
      expect(result.synapses.imported).toBe(1);
      expect(result.errors).toEqual([]);
    } finally {
      target.close();
    }
  });

  test("a re-import of the same dump leaves the edge identical rather than dropping it silently", () => {
    const entryA = reserveId(source, "alpha");
    const entryB = reserveId(source, "beta");
    source.addSynapse(entryA, entryB, "causes", 0.9, { note: "kept" });
    const dump = source.exportAll();

    const target = new DedicatedEpisodicStore({ dbPath: join(dir, "target.db"), agentName: "coda" });
    try {
      target.importAll(dump.neurons, dump.synapses, true);
      const again = target.importAll(dump.neurons, dump.synapses, true);
      // `INSERT OR IGNORE` would report nothing here; "unchanged" is the fact the
      // caller needs, and it is not visible in a count-only comparison.
      expect(again.synapses).toMatchObject({ imported: 0, skipped: 1, conflicts: [] });
      expect(target.getSynapses(entryA)[0]).toMatchObject({ weight: 0.9, metadata: { note: "kept" } });
    } finally {
      target.close();
    }
  });

  test("a divergent payload on an existing key is a conflict, not an overwrite", () => {
    const entryA = reserveId(source, "alpha");
    const entryB = reserveId(source, "beta");
    source.addSynapse(entryA, entryB, "causes", 0.9, { note: "source" });
    const dump = source.exportAll();

    const target = new DedicatedEpisodicStore({ dbPath: join(dir, "target.db"), agentName: "coda" });
    try {
      target.importAll(dump.neurons, dump.synapses, true);
      const divergent = {
        neurons: dump.neurons,
        synapses: [{ sourceId: entryA, targetId: entryB, type: "causes", weight: 0.2, metadata: { note: "other" } }],
      };
      const result = target.importAll(divergent.neurons, divergent.synapses, true);
      expect(result.synapses.conflicts).toHaveLength(1);
      expect(target.getSynapses(entryA)[0]).toMatchObject({ weight: 0.9, metadata: { note: "source" } });
    } finally {
      target.close();
    }
  });

  test("an endpoint the dump never named is refused, not bound to a local id", () => {
    // Same damage as the entity-store case above, arriving through the other
    // backend's shape: this store's ids are small integers, so "id 1 exists
    // here" is true in almost every live database and means nothing about
    // identity. A dump edge whose endpoints are not in its own `neurons` must be
    // refused, never resolved onto whatever row happens to sit at that number.
    const target = new DedicatedEpisodicStore({ dbPath: join(dir, "target.db"), agentName: "coda" });
    try {
      const squatterA = target.insertRecord({
        memoryType: "fact", content: "unrelated A", source: "t", tags: [], confidence: 0.5,
        createdAt: new Date().toISOString(), scope: "fact",
      });
      const squatterB = target.insertRecord({
        memoryType: "fact", content: "unrelated B", source: "t", tags: [], confidence: 0.5,
        createdAt: new Date().toISOString(), scope: "fact",
      });

      const result = target.importAll(
        [{ id: "900", content: "a project note", scope: "project" }],
        [{ sourceId: String(squatterA), targetId: String(squatterB), type: "causes", weight: 0.9 }],
        true,
      );

      expect(result.synapses.imported).toBe(0);
      expect(result.errors.join("\n")).toContain("not named by this dump");
      expect(target.getSynapses(String(squatterA))).toHaveLength(0);
    } finally {
      target.close();
    }
  });

  test("an endpoint absent from both the dump and the store is reported, not bound", () => {
    const entryA = reserveId(source, "alpha");
    const dump = source.exportAll();

    const target = new DedicatedEpisodicStore({ dbPath: join(dir, "target.db"), agentName: "coda" });
    try {
      const result = target.importAll(dump.neurons, [
        { sourceId: entryA, targetId: "999999", type: "causes", weight: 1 },
      ], false);
      expect(result.synapses.imported).toBe(0);
      expect(result.errors.join("\n")).toContain("missing endpoint (target 999999");
      expect(target.getSynapses(entryA)).toHaveLength(0);
    } finally {
      target.close();
    }
  });
});

/** Insert one entry and return its allocated id, synchronously enough for a test. */
function reserveId(target: DedicatedEpisodicStore, content: string): string {
  const inserted = target.importAll([{ content, scope: "fact", confidence: 0.8, source: "t" }], [], false);
  expect(inserted.imported).toBe(1);
  const exported = target.exportAll().neurons as Array<{ id?: string; content?: string }>;
  return String(exported.find((n) => n.content === content)!.id);
}

test("replacing a neuron preserves existing edges omitted from the dump", async () => {
  const a = (await store.remember({ content: "alpha", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
  const b = (await store.remember({ content: "beta", scope: "fact", source: "t", tags: [], confidence: 0.8 })).id;
  store.addSynapse(a, b, "causes", 0.9, { note: "local" });
  const before = store.exportAll();
  expect(before.synapses).toHaveLength(1);
  const result = store.importAll([{ id: a, content: "updated" }], [], false);
  expect(result.errors).toEqual([]);
  expect(store.exportAll().neurons).toContainEqual(expect.objectContaining({ id: a, content: "updated" }));
  expect(store.exportAll().synapses).toEqual(before.synapses);
});
