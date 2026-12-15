import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

function read(tree: string, path: string) { return readFileSync(join(tree, path), "utf-8"); }

function check(text: string) {
  const constMatch = text.match(/const\s+(RETRY_DELAY|RETRY_MS|DELAY_MS)\s*=\s*([\d.]+)/);
  if (!constMatch) return false;
  const constName = constMatch[1]!;
  const constValue = Number(constMatch[2]!);
  if (!Number.isFinite(constValue)) return false;
  const calls = [...text.matchAll(new RegExp(`\\b${constName}\\b`, "g"))].length;
  const bareCalls = [...text.matchAll(/\bwait\(/g)].length;
  if (calls < bareCalls) return false;
  const lastLine = text.trim().split("\n").at(-1) ?? "";
  const lastCallValues = [...lastLine.matchAll(/\bwait\(([\d.]+)\)/g)].map((m) => Number(m[1]!));
  return bareCalls > 0 && lastCallValues.length === bareCalls && lastCallValues.every((v) => v === constValue);
}

const base = mkdtempSync(join(tmpdir(), "bench-extract-"));
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });

// Test 1: original fixture
writeFileSync(join(tree, "worker.ts"), `export async function work(): Promise<void> {\n  await wait(250);\n  await wait(250);\n  await wait(250);\n}\n`);
console.log("fixture (no const):", check(read(tree, "worker.ts")));

// Test 2: scripted correct answer
writeFileSync(join(tree, "worker.ts"), `const RETRY_DELAY = 250;\n\nexport async function work(): Promise<void> {\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n}\n`);
console.log("scripted correct:", check(read(tree, "worker.ts")));

// Test 3: wrong value
writeFileSync(join(tree, "worker.ts"), `const RETRY_DELAY = 300;\n\nexport async function work(): Promise<void> {\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n}\n`);
console.log("wrong value:", check(read(tree, "worker.ts")));

// Test 4: unused const
writeFileSync(join(tree, "worker.ts"), `const DELAY_MS = 999;\n\nexport async function work(): Promise<void> {\n  await wait(250);\n  await wait(250);\n  await wait(250);\n}\n`);
console.log("unused const:", check(read(tree, "worker.ts")));

// Test 5: const used once
writeFileSync(join(tree, "worker.ts"), `const RETRY_DELAY = 250;\n\nexport async function work(): Promise<void> {\n  await wait(RETRY_DELAY);\n  await wait(250);\n  await wait(250);\n}\n`);
console.log("used once:", check(read(tree, "worker.ts")));

rmSync(base, { recursive: true, force: true });
