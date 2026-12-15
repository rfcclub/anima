import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

function read(tree: string, path: string) {
  return readFileSync(join(tree, path), "utf-8");
}

const base = mkdtempSync(join(tmpdir(), "bench-behavioral-"));
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });

// Test scripted worker.ts
writeFileSync(join(tree, "worker.ts"), `const RETRY_DELAY = 250;\n\nexport async function work(): Promise<void> {\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n}\n`);

// Test with unused const
writeFileSync(join(tree, "worker.ts"), `const DELAY_MS = 999;\n\nexport async function work(): Promise<void> {\n  await wait(250);\n  await wait(250);\n  await wait(250);\n}\n`);

const script = `
  try {
    const calls: number[] = [];
    globalThis.wait = (ms: number) => { calls.push(ms); return Promise.resolve(); };
    const m = await import("./worker.ts");
    if (typeof m.work !== "function") return false;
    await m.work();
    return calls.length === 3 && calls.every((c) => c === 250);
  } catch (e) {
    return false;
  }
`;

const checkScript = `const __json = JSON.stringify; (async () => { const out = ${script}; console.log(__json(out)); })();`;
writeFileSync(join(tree, "__check.js"), checkScript);

const proc = Bun.spawnSync([process.execPath, join(tree, "__check.js")], {
  cwd: tree,
  env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tree, TMPDIR: tree },
  timeout: 15000,
  stdout: "pipe",
  stderr: "pipe",
});

const out = `${proc.stdout?.toString() ?? ""}${proc.stderr?.toString() ?? ""}`;
console.log("exit code:", proc.exitCode);
console.log("output:", out.trim());

rmSync(base, { recursive: true, force: true });
