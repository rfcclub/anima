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
