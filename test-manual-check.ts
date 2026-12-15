import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "bench-manual-"));
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });
writeFileSync(join(tree, "util.ts"), 'export function newName(value: number): number {\n  return value * 2;\n}\n');
const script = `try { const out = await (async () => { const m = await import("./util.ts"); return [typeof m.newName, m.newName?.(2), typeof m.oldName]; })(); console.log(JSON.stringify(out)); } catch (e) { console.error(e); process.exit(1); }`;
writeFileSync(join(tree, "__check.js"), script);
const proc = Bun.spawnSync([process.execPath, join(tree, "__check.js")], {
  cwd: tree,
  env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tree, TMPDIR: tree },
  timeout: 15000,
  stdout: "pipe",
  stderr: "pipe",
});
console.log("exit:", proc.exitCode, "out:", (proc.stdout?.toString() ?? "").trim(), "err:", (proc.stderr?.toString() ?? "").trim());
rmSync(base, { recursive: true, force: true });
