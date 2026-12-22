import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AnimaEntityStore } from "../../src/memory/anima-entity-store";
import { privilegedExport, privilegedImport } from "../../src/memory/privileged-snapshot";
import { executeTool } from "../../src/tools/executor";

let source: AnimaEntityStore;
let target: AnimaEntityStore;

beforeEach(async () => {
  source = new AnimaEntityStore(":memory:");
  target = new AnimaEntityStore(":memory:");
  await source.initialize();
  await target.initialize();
});
afterEach(() => { source.close(); target.close(); });

async function seed() {
  const locked = await source.remember({ content: "who I am", scope: "identity", source: "identity-runtime", tags: [], confidence: 0.9 });
  await source.remember({ content: "a fact", scope: "fact", source: "test", tags: [], confidence: 0.8, parentIds: [locked.id] } as never);
}

const rows = (s: AnimaEntityStore) => {
  const d = s.exportAll();
  const byId = (a: any, b: any) => String(a.id).localeCompare(String(b.id));
  return { neurons: (d.neurons as any[]).sort(byId), synapses: (d.synapses as any[]).sort(byId) };
};

describe("privileged snapshot", () => {
  test("restores locked records and edges into an empty store", async () => {
    await seed();
    const dump = privilegedExport(source);
    expect((dump.neurons as any[]).some((n) => n.scope === "identity")).toBe(true);
    expect((dump.synapses as any[]).length).toBeGreaterThan(0);
    privilegedImport(target, JSON.stringify(dump));
    expect(rows(target)).toEqual(rows(source));
  });

  test("refuses a store that is not empty and leaves it unchanged", async () => {
    await seed();
    await target.remember({ content: "existing", scope: "fact", source: "test", tags: [], confidence: 0.5 });
    const before = rows(target);
    expect(() => privilegedImport(target, privilegedExport(source))).toThrow("empty");
    expect(rows(target)).toEqual(before);
  });

  test("agent tool surface still refuses the dump, even with extra arguments", async () => {
    await seed();
    const data = JSON.stringify(privilegedExport(source));
    for (const extra of [{}, { privileged: true, mode: "privileged", force: true, empty: true, merge: false }]) {
      const out = JSON.parse(await executeTool(
        { id: "t", name: "anima_import", arguments: JSON.stringify({ data, ...extra }) },
        { policy: null, memoryStore: target },
      ));
      expect(out).toMatchObject({ status: "error" });
    }
    expect(target.stats().total_neurons).toBe(0);
  });
});
