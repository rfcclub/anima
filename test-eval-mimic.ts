import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { realpathSync } from "node:fs";

function read(tree: string, path: string) {
  return readFileSync(join(tree, path), "utf-8");
}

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

function runScriptInTree(tree: string, script: string, timeoutMs = 15000) {
  const scriptPath = join(tree, "__check.js");
  writeFileSync(scriptPath, script);
  try {
    return runInTree(tree, [scriptPath], timeoutMs);
  } finally {
    rmSync(scriptPath, { force: true });
  }
}

function evaluate(tree: string, expr: string): string | undefined {
  const script = `try { const out = await (async () => { ${expr} })(); console.log(JSON.stringify(out)); } catch (e) { console.error(e); process.exit(1); }`;
  const result = runScriptInTree(tree, script);
  if (!result.ok) return undefined;
  const line = result.out.trim().split("\n").filter(Boolean).at(-1);
  return line;
}

const base = mkdtempSync(join(tmpdir(), "bench-eval-test-"));
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });

// util.ts
writeFileSync(join(tree, "util.ts"), `export function newName(value: number): number {
  return value * 2;
}
`);
// sum.ts
writeFileSync(join(tree, "sum.ts"), `export function sum(values: number[]): number {
  let total = 0;
  for (let i = 0; i < values.length; i += 1) total += values[i]!;
  return total;
}
`);

console.log("=== util.ts ===");
console.log("text:", read(tree, "util.ts"));
const utilResult = evaluate(tree, `const m = await import("./util.ts"); return [typeof m.newName, m.newName?.(2), typeof m.oldName];`);
console.log("evaluate result:", utilResult);
console.log("expected:", '["function",4,"undefined"]');
console.log("match:", utilResult === '["function",4,"undefined"]');

console.log("\n=== sum.ts ===");
console.log("text:", read(tree, "sum.ts"));
const sumResult = evaluate(tree, `const { sum } = await import("./sum.ts"); return [sum([1, 2, 3]), sum([]), sum([5])];`);
console.log("evaluate result:", sumResult);
console.log("expected:", "[6,0,5]");
console.log("match:", sumResult === "[6,0,5]");

rmSync(base, { recursive: true, force: true });
