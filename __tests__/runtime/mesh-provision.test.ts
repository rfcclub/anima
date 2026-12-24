import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const provision = resolve(import.meta.dir, "../../scripts/provision-mesh.ts");

for (const available of [true, false]) {
  test(`provision ${available ? "installs a required peer" : "fails for an unavailable pin"} and restores the public manifest and lock`, async () => {
    const root = mkdtempSync(join(tmpdir(), "mesh-provision-"));
    try {
      const manifest = JSON.stringify({ name: "fixture", peerDependencies: { "colony-mesh": "file:./mesh" }, peerDependenciesMeta: { "colony-mesh": { optional: true } } });
      writeFileSync(join(root, "package.json"), manifest);
      if (available) {
        mkdirSync(join(root, "mesh"));
        writeFileSync(join(root, "mesh/package.json"), JSON.stringify({ name: "colony-mesh", version: "1.0.0", exports: { ".": "./index.js", "./a2a/mesh-sidecar-socket": "./index.js" } }));
        writeFileSync(join(root, "mesh/index.js"), "export const fixture = true;");
      }
      const result = Bun.spawn([process.execPath, provision], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const [exitCode, stdout, stderr] = await Promise.all([result.exited, new Response(result.stdout).text(), new Response(result.stderr).text()]);
      expect({ success: exitCode === 0, diagnostic: (exitCode === 0) === available ? "" : stdout + stderr }).toEqual({ success: available, diagnostic: "" });
      expect(readFileSync(join(root, "package.json"), "utf8")).toBe(manifest);
      expect(existsSync(join(root, "bun.lock"))).toBe(false);
      expect(existsSync(join(root, "node_modules/colony-mesh"))).toBe(available);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
}
