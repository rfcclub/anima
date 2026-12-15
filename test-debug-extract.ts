import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { realpathSync } from "node:fs";

function read(tree: string, path: string) {
  return readFileSync(join(tree, path), "utf-8");
}

function evaluate(tree: string, expr: string): boolean {
  const script = `try { const out = await (async () => { ${expr} })(); console.log(JSON.stringify(out)); } catch (e) { console.error(e); process.exit(1); }`;
  const scriptPath = join(tree, "__check.js");
  writeFileSync(scriptPath, script);
  try {
    const proc = Bun.spawnSync([process.execPath, scriptPath], {
      cwd: tree,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tree, TMPDIR: tree },
      timeout: 15_000,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = `${proc.stdout?.toString() ?? ""}${proc.stderr?.toString() ?? ""}`;
    if (proc.exitCode !== 0) return false;
    const line = out.trim().split("\n").filter(Boolean).at(-1);
    return line === "true";
  } finally {
    rmSync(scriptPath, { force: true });
  }
}

const base = mkdtempSync(join(tmpdir(), "bench-extract-"));
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });

// Test 1: scripted correct
writeFileSync(join(tree, "worker.ts"), `const RETRY_DELAY = 250;

export async function work(): Promise<void> {
  await wait(RETRY_DELAY);
  await wait(RETRY_DELAY);
  await wait(RETRY_DELAY);
}
`);
console.log("scripted correct:", evaluate(tree, `
  const calls: number[] = [];
  globalThis.wait = (ms: number) => { calls.push(ms); return Promise.resolve(); };
  const m = await import("./worker.ts");
  await m.work();
  calls.length === 3 && calls.every(v => v === 250);
`));

// Test 2: wrong value
writeFileSync(join(tree, "worker.ts"), `const RETRY_DELAY = 300;

export async function work(): Promise<void> {
  await wait(RETRY_DELAY);
  await wait(RETRY_DELAY);
  await wait(RETRY_DELAY);
}
`);
console.log("wrong value:", evaluate(tree, `
  const calls: number[] = [];
  globalThis.wait = (ms: number) => { calls.push(ms); return Promise.resolve(); };
  const m = await import("./worker.ts");
  await m.work();
  calls.length === 3 && calls.every(v => v === 250);
`));

// Test 3: bare 250s
writeFileSync(join(tree, "worker.ts"), `export async function work(): Promise<void> {
  await wait(250);
  await wait(250);
  await wait(250);
}
`);
console.log("bare 250s:", evaluate(tree, `
  const calls: number[] = [];
  globalThis.wait = (ms: number) => { calls.push(ms); return Promise.resolve(); };
  const m = await import("./worker.ts");
  await m.work();
  calls.length === 3 && calls.every(v => v === 250);
`));

// Test 4: only 2 calls
writeFileSync(join(tree, "worker.ts"), `const RETRY_DELAY = 250;

export async function work(): Promise<void> {
  await wait(RETRY_DELAY);
  await wait(RETRY_DELAY);
}
`);
console.log("only 2 calls:", evaluate(tree, `
  const calls: number[] = [];
  globalThis.wait = (ms: number) => { calls.push(ms); return Promise.resolve(); };
  const m = await import("./worker.ts");
  await m.work();
  calls.length === 3 && calls.every(v => v === 250);
`));

rmSync(base, { recursive: true, force: true });
