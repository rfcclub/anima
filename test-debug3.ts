import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

function read(tree: string, path: string) {
  return readFileSync(join(tree, path), "utf-8");
}
function writeFile(tree: string, path: string, content: string) {
  mkdirSync(dirname(join(tree, path)), { recursive: true });
  writeFileSync(join(tree, path), content);
}

const base = mkdtempSync(join(tmpdir(), "bench-debug-"));
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });
writeFile(tree, "util.ts", "export function oldName(value: number): number {\n  return value * 2;\n}\n");

// simulate scripted planner edits
writeFile(tree, "util.ts", "export function newName(value: number): number {\n  return value * 2;\n}\n");

const text = read(tree, "util.ts");
console.log("text:", JSON.stringify(text));

const script = `try { const m = await import("./util.ts"); console.log(JSON.stringify([typeof m.newName, m.newName?.(2), typeof m.oldName])); } catch (e) { console.error(e); process.exit(1); }`;
writeFile(tree, "__check.js", script);

const proc = Bun.spawnSync([process.execPath, "__check.js"], {
  cwd: tree,
  env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tree, TMPDIR: tree },
  timeout: 15000,
  stdout: "pipe",
  stderr: "pipe",
});
const out = `${proc.stdout?.toString() ?? ""}${proc.stderr?.toString() ?? ""}`.trim();
console.log("exit:", proc.exitCode, "out:", out);

rmSync(base, { recursive: true, force: true });
