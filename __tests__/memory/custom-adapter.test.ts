import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomMemoryAdapter } from "../../src/memory/custom-adapter";

test("Separate rooms retain their own namespace and explicit entries keep theirs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recall-"));
  try {
    const entityScript = join(dir, "fixture.mjs");
    writeFileSync(entityScript, `
      const neuron = { id: "1", content: "result", type: "fact", activation: 1 };
      console.log(JSON.stringify(process.argv.includes("entries")
        ? [{ ...neuron, namespace: "common", timestamp: new Date().toISOString() }]
        : { neurons: [neuron] }));
    `);
    for (const roomKey of ["room-1", "room-2"]) {
      const adapter = new CustomMemoryAdapter({ entityScript, roomKey, fallback: false });
      const options = { mode: "neural" as const, namespace: "query-filter" };
      expect((await adapter.recall("neurons", options))[0]?.namespace).toBe(roomKey);
      expect((await adapter.recall("entries", options))[0]?.namespace).toBe("common");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
