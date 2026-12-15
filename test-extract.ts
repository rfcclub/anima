import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "bench-extract-"));
const tree = join(base, "tree");
mkdirSync(tree, { recursive: true });

function testCase(name: string, content: string) {
  writeFileSync(join(tree, "worker.ts"), content);
  const text = readFileSync(join(tree, "worker.ts"), "utf-8");
  const constMatch = text.match(/const\s+(RETRY_DELAY|RETRY_MS|DELAY_MS)/);
  const constName = constMatch ? constMatch[1] : null;
  const constValue = constMatch ? Number(text.match(new RegExp(`const\\s+${constName}\\s*=\\s*(\\d+)`))?.[1] ?? NaN) : NaN;
  const callRegex = new RegExp(`\\b(${constName || "RETRY_DELAY"})\\b`);
  const bareCalls = (text.match(/\bwait\(\s*(\d+)\s*\)/g) ?? []).filter((m) => !callRegex.test(m)).length;
  const constCalls = (text.match(new RegExp(`\\b${constName || "RETRY_DELAY"}\\b`, "g")) ?? []).length - 1;
  const lastLine = text.trim().split("\n").pop() || "";
  let passed = false;
  try {
    const m = require(join(tree, "worker.ts"));
    // Wait for async if needed
    if (m.work && typeof m.work === "function") {
      // Not running async, just checking structure
    }
  } catch {}
  passed = !!constName && bareCalls === 0 && constCalls >= 3;
  console.log(`${name}: ${passed ? "PASS" : "FAIL"} (const=${constName}, bareCalls=${bareCalls}, constCalls=${constCalls})`);
}

// Comment only - should FAIL (no real const)
testCase("comment only", `// renamed from oldName\nawait wait(250);\nawait wait(250);\nawait wait(250);\n`);

// Correct with comment - should PASS
testCase("correct + comment", `// renamed from oldName\nconst RETRY_DELAY = 250;\nawait wait(RETRY_DELAY);\nawait wait(RETRY_DELAY);\nawait wait(RETRY_DELAY);\n`);

// Wrong value const + bare calls - should FAIL
testCase("wrong value + bare", `const RETRY_DELAY = 999;\nawait wait(250);\nawait wait(250);\nawait wait(250);\n`);

rmSync(base, { recursive: true, force: true });
