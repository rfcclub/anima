import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { realpathSync } from "node:fs";

function read(tree: string, path: string) {
  return readFileSync(join(tree, path), "utf-8");
}

function scratch(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "bench-debug-")));
  return base;
}

const base = scratch();
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });
writeFileSync(join(tree, "util.ts"), "export function newName(value: number): number {\n  return value * 2;\n}\n");

const expr = 'const m = await import("./util.ts"); return [typeof m.newName, m.newName?.(2), typeof m.oldName];';
const script = `try { const out = await (async () => { ${expr} })(); console.log(JSON.stringify(out)); } catch (e) { console.error(e); process.exit(1); }`;
const scriptPath = join(tree, "__check.js");
writeFileSync(scriptPath, script);

const { execSync } = require("child_process");
try {
  const out = execSync(`bun ${scriptPath}`, { cwd: tree, encoding: "utf-8" });
  console.log("direct exec out:", out.trim());
} catch (e) {
  console.log("direct exec error:", e.message);
}

rmSync(base, { recursive: true, force: true });
