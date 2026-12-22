import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import { executeTool } from "../../src/tools/executor";

let store: AnimaEntityStore;
let id: string;

beforeEach(async () => {
  store = new AnimaEntityStore(":memory:");
  await store.initialize();
  const entry = await store.remember({ content: "protected memory", scope: "identity", source: "identity-runtime", tags: [], confidence: 0.9 });
  id = entry.id;
});
afterEach(() => store.close());

async function call(name: string, args: Record<string, unknown>) {
  return JSON.parse(await executeTool({ id: "test", name, arguments: JSON.stringify(args) }, { policy: null, memoryStore: store }));
}

describe("locked memory tool writes", () => {
  test("refuses update", async () => {
    expect(await call("anima_update", { id, content: "changed" })).toMatchObject({ status: "error" });
    expect(store.getNeuron(id)?.content).toBe("protected memory");
  });
  test("refuses forget but preserves unknown id behavior", async () => {
    expect(await call("anima_forget", { id })).toMatchObject({ status: "error" });
    expect(store.getNeuron(id)).not.toBeNull();
    expect(await call("anima_forget", { id: "missing" })).toMatchObject({ status: "ok" });
  });
  test("refuses import of locked scope", async () => {
    expect(await call("anima_import", { data: JSON.stringify({ neurons: [{ id: "new", type: "identity", scope: "identity", content: "new" }] }) })).toMatchObject({ status: "error" });
    expect(store.getNeuron("new")).toBeNull();
  });
  test("refuses import that hides a locked type behind an empty scope", async () => {
    // `scope: ""` is not a memory scope, but both stores read a record back
    // with `scope || type || "fact"`, so the record lands in the locked scope
    // its `type` names. A guard resolved with `??` sees "" and lets it through.
    const data = JSON.stringify({ neurons: [{ id: "new", type: "identity", scope: "", content: "new" }] });
    expect(await call("anima_import", { data })).toMatchObject({ status: "error" });
    expect(store.getNeuron("new")).toBeNull();
  });
  test("refuses import whose type names a locked scope even under a writable scope", async () => {
    // `type` is persisted and `exportAll` selects on `scope IN (...) OR type IN (...)`,
    // so a writable scope cannot carry a locked type either.
    const data = JSON.stringify({ neurons: [{ id: "new", type: "heartwood", scope: "fact", content: "new" }] });
    expect(await call("anima_import", { data })).toMatchObject({ status: "error" });
    expect(store.getNeuron("new")).toBeNull();
  });
  test("refuses import overwrite of locked id", async () => {
    expect(await call("anima_import", { merge: false, data: JSON.stringify({ neurons: [{ id, type: "fact", scope: "fact", content: "changed" }] }) })).toMatchObject({ status: "error" });
    expect(store.getNeuron(id)?.content).toBe("protected memory");
  });
  test("refuses entire invalidation when source includes a locked entry", async () => {
    const writable = await store.remember({ content: "writable memory", scope: "fact", source: "identity-runtime", tags: [], confidence: 0.8 });
    expect(await call("anima_invalidate", { source: "identity-runtime", confirm: true })).toMatchObject({ status: "error" });
    // `low_confidence_count` lives on diagnose(), not stats(); it is also the
    // assertion that matters — a partial invalidation would drop this to 1.
    expect(store.diagnose().low_confidence_count).toBe(0);
    expect(store.getNeuron(writable.id)).not.toBeNull();
  });
  test("writable remember and update still work", async () => {
    const remembered = await call("anima_remember", { content: "writable memory", scope: "fact" });
    expect(remembered.id).toBeDefined();
    expect(await call("anima_update", { id: remembered.id, content: "updated memory" })).toMatchObject({ status: "ok" });
    expect(store.getNeuron(remembered.id)?.content).toBe("updated memory");
  });
});

/**
 * The three gaps the first round of review missed, each pinned by a probe that
 * reproduced it against `fc24071a` before the fix.
 */
describe("scope authority and import robustness", () => {
  /** Insert a row whose scope lives only in the metadata marker, as legacy writers wrote it. */
  function insertMetadataScoped(id: string, type: string, marker: string) {
    const now = new Date().toISOString();
    (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
      "INSERT INTO neurons (id,type,content,scope,tags,source,confidence,metadata,access_count,created_at,updated_at) VALUES (?,?,?,NULL,'[]',?,0.9,?,0,?,?)",
      [id, type, "owner rule", "identity-runtime", JSON.stringify({ _scope: marker }), now, now],
    );
  }

  test("refuses update of a row whose only locked marker is metadata._scope", async () => {
    // `embedding-egress.ts` treats `metadata._scope` as authoritative and keeps
    // this row off the provider. A write guard that reads only the `scope`
    // column and `type` sees "fact" and lets an agent overwrite a record the
    // egress boundary refuses to even transmit (#986).
    insertMetadataScoped("meta-update", "fact", "identity");
    expect(await call("anima_update", { id: "meta-update", content: "hijacked" })).toMatchObject({ status: "error" });
    expect(store.getNeuron("meta-update")?.content).toBe("owner rule");
  });

  test("refuses forget of a row whose only locked marker is metadata._scope", async () => {
    insertMetadataScoped("meta-forget", "fact", "heartwood");
    expect(await call("anima_forget", { id: "meta-forget" })).toMatchObject({ status: "error" });
    expect(store.getNeuron("meta-forget")).not.toBeNull();
  });

  test("a non-object payload entry is reported, not thrown", async () => {
    // A guard that dereferences every entry before `importAll` sees it turns a
    // reported error into a thrown one, losing the rest of the report (#986).
    const result = await call("anima_import", { data: JSON.stringify({ neurons: [null, "str"] }) });
    expect(result).toMatchObject({ imported: 0 });
    expect(result.errors.length).toBeGreaterThan(0);
  });

  test("an export → import round trip still restores under merge", async () => {
    // The dump carries the locked row. `merge` skips an id that already exists,
    // so nothing locked is written and the restore must not be refused — a
    // guard that inspects the payload instead of the write blocks backups.
    await store.remember({ content: "writable memory", scope: "fact", source: "agent-tool", tags: [], confidence: 0.8 });
    const dump = store.exportAll();
    expect(dump.neurons.some((n) => (n as { scope?: string }).scope === "identity")).toBe(true);
    expect(await call("anima_import", { data: JSON.stringify(dump) })).toMatchObject({ imported: 0, skipped: 2 });
    expect(store.getNeuron(id)?.content).toBe("protected memory");
  });

  test("an export of a store with locked records restores into an empty store", async () => {
    const fact = await store.remember({ content: "writable memory", scope: "fact", source: "agent-tool", tags: [], confidence: 0.8 });
    const other = await store.remember({ content: "second fact", scope: "fact", source: "agent-tool", tags: [], confidence: 0.8 });
    store.addSynapse(id, fact.id, "derives_from");
    store.addSynapse(other.id, fact.id, "related");
    const dump = await call("anima_export", {});
    expect(dump.neurons.map((n: { id: string }) => n.id).sort()).toEqual([fact.id, other.id].sort());
    expect(dump.synapses.every((s: { source_id: string; target_id: string }) => s.source_id !== id && s.target_id !== id)).toBe(true);
    expect(dump.excluded.locked_neurons).toBe(1);
    const empty = new AnimaEntityStore(":memory:");
    await empty.initialize();
    try {
      const raw = await executeTool({ id: "t", name: "anima_import", arguments: JSON.stringify({ data: JSON.stringify(dump) }) }, { policy: null, memoryStore: empty });
      expect(JSON.parse(raw)).toMatchObject({ imported: 2, errors: [] });
      expect(empty.getNeuron(fact.id)).not.toBeNull();
      expect(empty.getNeuron(id)).toBeNull();
    } finally {
      empty.close();
    }
  });
  test("a backend that cannot preflight an invalidation is refused, not bypassed", async () => {
    // Without `dryRunInvalidateBySource` there is no set to guard, so the write
    // must not proceed unenumerated (#986 review, finding 1).
    const { executeTool } = await import("../../src/tools/executor");
    const partial = {
      getNeuron: () => null,
      remember: async () => ({ id: "x" }),
      forget: async () => {},
      recall: async () => [],
      bootstrap: async () => [],
      invalidateBySource: () => 1,
    } as unknown as Parameters<typeof executeTool>[1]["memoryStore"];
    const raw = await executeTool(
      { id: "t", name: "anima_invalidate", arguments: JSON.stringify({ source: "s", confirm: true }) },
      { policy: null, memoryStore: partial },
    );
    expect(JSON.parse(raw)).toMatchObject({ status: "error" });
  });
});
