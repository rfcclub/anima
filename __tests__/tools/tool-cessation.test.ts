import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool } from "../../src/tools/executor";

const call = (name: string, args: Record<string, unknown>) => ({ id: "c", name, arguments: JSON.stringify(args) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("tool cessation on abort", () => {
  test("aborting bash kills the process: it never writes its marker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cease-"));
    try {
      const marker = join(dir, "marker");
      const controller = new AbortController();
      const run = executeTool(call("bash", { command: `sleep 1.5; touch ${marker}` }), { cwd: dir, policy: null, signal: controller.signal });
      await sleep(200);
      controller.abort();
      await run;
      await sleep(2000);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("aborting grep kills the process and returns promptly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cease-"));
    try {
      writeFileSync(join(dir, "a.txt"), "x\n");
      const controller = new AbortController();
      controller.abort();
      const started = Date.now();
      await executeTool(call("grep", { pattern: "x", path: "a.txt" }), { cwd: dir, policy: null, signal: controller.signal });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a read and a glob stop when the signal fires mid-run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cease-"));
    try {
      writeFileSync(join(dir, "big.txt"), "line\n".repeat(2_000_000));
      for (let i = 0; i < 200; i++) writeFileSync(join(dir, `f${i}.txt`), "");
      const readCtl = new AbortController();
      const read = executeTool(call("read", { path: "big.txt" }), { cwd: dir, policy: null, signal: readCtl.signal });
      readCtl.abort();
      expect(await read).toContain("stopped");
      const globCtl = new AbortController();
      const glob = executeTool(call("glob", { pattern: "*.txt" }), { cwd: dir, policy: null, signal: globCtl.signal });
      globCtl.abort();
      expect(await glob).toMatch(/stopped|aborted/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
