import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool } from "../../src/tools/executor";

const dirs: string[] = [];
const saved = { dir: process.env.ANIMA_TOOL_SCRATCH_DIR, max: process.env.ANIMA_TOOL_RESULT_MAX_CHARS };
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (saved.dir === undefined) delete process.env.ANIMA_TOOL_SCRATCH_DIR; else process.env.ANIMA_TOOL_SCRATCH_DIR = saved.dir;
  if (saved.max === undefined) delete process.env.ANIMA_TOOL_RESULT_MAX_CHARS; else process.env.ANIMA_TOOL_RESULT_MAX_CHARS = saved.max;
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "rc-"));
  dirs.push(dir);
  process.env.ANIMA_TOOL_SCRATCH_DIR = dir;
  return dir;
}

const bash = (command: string) => executeTool({ id: "t", name: "bash", arguments: JSON.stringify({ command }) }, { policy: null });

describe("tool result cap (#1533)", () => {
  test("a 100,000-character result is cut to the limit, keeps first and last lines, and names the file with the rest", async () => {
    scratch();
    delete process.env.ANIMA_TOOL_RESULT_MAX_CHARS;
    const result = await bash("echo FIRST-LINE; head -c 100000 /dev/zero | tr '\\0' a; echo; echo LAST-LINE");
    expect(result.length).toBeLessThanOrEqual(16_000);
    expect(result.startsWith("FIRST-LINE")).toBe(true);
    expect(result.trimEnd().endsWith("LAST-LINE")).toBe(true);
    const file = /full text is in (\S+);/.exec(result)?.[1];
    expect(file).toBeDefined();
    const full = readFileSync(file!, "utf8");
    expect(full.length).toBeGreaterThan(100_000);
    expect(full).toContain("FIRST-LINE");
  });

  test("the limit is configurable and a short result is untouched", async () => {
    scratch();
    process.env.ANIMA_TOOL_RESULT_MAX_CHARS = "2000";
    expect((await bash("head -c 5000 /dev/zero | tr '\\0' b")).length).toBeLessThanOrEqual(2000);
    expect(await bash("echo hi")).toBe("hi\n");
  });
});
