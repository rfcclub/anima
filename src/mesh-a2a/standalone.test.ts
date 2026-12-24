import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMeshTool } from "./agent-tools";

test("Mesh tool reports unavailable when the integration cannot resolve", async () => {
  const home = mkdtempSync(join(tmpdir(), "anima-no-mesh-"));
  const previous = process.env.ANIMA_HOME;
  process.env.ANIMA_HOME = home;
  try {
    const missing = async () => { throw new Error("missing package"); };
    expect(await runMeshTool("mesh_agents", {}, "example", missing)).toContain("mesh unavailable");
  } finally {
    if (previous === undefined) delete process.env.ANIMA_HOME;
    else process.env.ANIMA_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});
