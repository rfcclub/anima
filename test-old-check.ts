import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "bench-old-check-"));
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });
writeFileSync(join(tree, "util.ts"), "export function newName(value: number): number {\n  return value * 2;\n}\n");

function runInTree(tree: string, argv: string[], timeoutMs = 15000) {
  const proc = Bun.spawnSync([process.execPath, ...argv], {
    cwd: tree,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tree, TMPDIR: tree },
    timeout: timeoutMs,
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = `${proc.stdout?.toString() ?? ""}${proc.stderr?.toString() ?? ""}`;
  return { ok: proc.exitCode === 0, out };
}

function evaluate(tree: string, expr: string): string | undefined {
  const result = runInTree(tree, ["-e", `const out = await (async () => { ${expr} })(); console.log(JSON.stringify(out));`]);
  if (!result.ok) return undefined;
  const line = result.out.trim().split("\n").filter(Boolean).at(-1);
  return line;
}

const check = (tree: string) => {
  if (readFileSync(join(tree, "util.ts"), "utf-8").includes("oldName")) return false;
  return evaluate(tree, `const m = await import("./util.ts"); return [typeof m.newName, m.newName?.(2), typeof m.oldName];`) === '["function",4,"undefined"]';
};

console.log("patched old check:", check(tree));
rmSync(base, { recursive: true, force: true });
