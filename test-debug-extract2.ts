import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { realpathSync } from "node:fs";

function read(tree: string, path: string) {
  return readFileSync(join(tree, path), "utf-8");
}

const scriptedContent = `const RETRY_DELAY = 250;\n\nexport async function work(): Promise<void> {\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n}\n`;

const base = mkdtempSync(join(tmpdir(), "bench-extract-"));
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });
writeFileSync(join(tree, "worker.ts"), scriptedContent);

const text = read(tree, "worker.ts");
console.log("=== worker.ts ===");
console.log(text);

const constMatch = text.match(/const\s+(RETRY_DELAY|RETRY_MS|DELAY_MS)\s*=\s*([\d.]+)/);
console.log("constMatch:", constMatch ? [constMatch[1], constMatch[2]] : null);

if (constMatch) {
  const constName = constMatch[1]!;
  const constValue = Number(constMatch[2]!);
  const calls = [...text.matchAll(new RegExp(`\\b${constName}\\b`, "g"))].length;
  const bareCalls = [...text.matchAll(/\bwait\(/g)].length;
  const waitCalls = [...text.matchAll(/\bwait\(([\d.]+)\)/g)].map((m) => Number(m[1]!));
  console.log("constName:", constName);
  console.log("constValue:", constValue);
  console.log("calls:", calls);
  console.log("bareCalls:", bareCalls);
  console.log("waitCalls:", waitCalls);
  console.log("result:", bareCalls > 0 && waitCalls.length === bareCalls && waitCalls.every((v) => v === constValue));
}

rmSync(base, { recursive: true, force: true });
