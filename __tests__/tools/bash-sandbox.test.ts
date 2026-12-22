import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool } from "../../src/tools/executor";
import { prepareBashSandbox } from "../../src/tools/bash-sandbox";
import { probeSandbox } from "../../src/work/sandbox";
import type { ToolPolicy } from "../../src/config/types";

const mac = process.platform === "darwin" && probeSandbox().ok;
const macTest = mac ? test : test.skip;

let base: string;
let root: string;
let outside: string;
let secret: string;
const policy = (): ToolPolicy => ({ allowedRoots: [root], enforce: "block" });
const bash = (command: string, p: ToolPolicy = policy()) =>
  executeTool({ id: "1", name: "bash", arguments: JSON.stringify({ command }) }, { cwd: root, policy: p, logViolation: () => {}, logCommand: () => {} });

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "bash-sandbox-test-")));
  root = join(base, "root");
  outside = join(base, "outside");
  secret = join(base, "secret");
  for (const d of [root, outside, secret]) mkdirSync(d);
  writeFileSync(join(secret, "key"), "hunter2");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("bash sandbox at enforce: block", () => {
  test("unavailable sandbox refuses without running the command", () => {
    const marker = join(tmpdir(), `bash-sandbox-marker-${process.pid}`);
    const result = prepareBashSandbox(policyFor(), { probe: () => ({ ok: false, reason: "isolation unavailable: test" }) });
    expect(result.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test("non-macOS platform is refused", () => {
    const result = prepareBashSandbox(policyFor(), { platform: "linux" });
    expect(result.ok).toBe(false);
  });

  macTest("ordinary command inside the roots succeeds", async () => {
    expect(await bash("echo hi > ok.txt && cat ok.txt")).toContain("hi");
    expect(readFileSync(join(root, "ok.txt"), "utf8")).toBe("hi\n");
  });

  macTest("a write outside the roots fails", async () => {
    const target = join(outside, "x");
    const out = await bash(`echo no > '${target}'`);
    expect(out).toMatch(/not permitted|denied/i);
    expect(existsSync(target)).toBe(false);
  });

  macTest("the per-run temp dir is writable and removed afterwards", async () => {
    const out = await bash('echo t > "$TMPDIR/f" && echo "$TMPDIR"');
    const dir = out.trim().split("\n").pop()!;
    expect(dir.length).toBeGreaterThan(0);
    expect(existsSync(dir)).toBe(false);
  });

  macTest("warn mode does not sandbox", async () => {
    const target = join(outside, "warn");
    await bash(`echo w > '${target}'`, { allowedRoots: [root], enforce: "warn" });
    expect(existsSync(target)).toBe(true);
  });
});

function policyFor(): ToolPolicy {
  return { allowedRoots: [tmpdir()], enforce: "block" };
}

describe("denied read", () => {
  macTest("a read of a denied location fails", () => {
    const r = prepareBashSandbox(policy(), { denyReadRoots: () => [secret] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    try {
      const p = Bun.spawnSync(r.sandbox.wrap(["cat", join(secret, "key")]));
      expect(p.exitCode).not.toBe(0);
      expect(p.stdout.toString()).not.toContain("hunter2");
    } finally {
      r.sandbox.dispose();
    }
  });
});
