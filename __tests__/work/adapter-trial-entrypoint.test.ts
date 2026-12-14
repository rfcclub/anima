import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratchEntrypoint = () => import("../../scripts/work-adapter-scratch");

function fixture(withRemote = false): string {
  const root = mkdtempSync(join(tmpdir(), "adapter-scratch-"));
  for (const dir of ["tree", "git", "tmp", "home"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "tree", "README.md"), "hello\n");
  writeFileSync(join(root, "tree", ".git"), `gitdir: ${join(root, "git")}\n`);
  writeFileSync(join(root, "git", "config"), withRemote ? "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n" : "[core]\n  bare = false\n");
  return root;
}

describe("work-adapter-scratch entrypoint", () => {
  test("dry run is not run without the live flag, even against a fixture with a remote", async () => {
    const root = fixture(true);
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({ root, live: false }));
      expect(result).toBe("not run");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a live run against a repo with a configured remote is refused", async () => {
    const root = fixture(true);
    let runs = 0;
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return []; },
      }));
      expect(result).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a mocked cleanup failure reports fail", async () => {
    const root = mkdtempSync(join(tmpdir(), "adapter-scratch-cleanup-"));
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({ root: join(root, "missing"), live: true, cleanup: async () => "cleanup-failed" }));
      expect(result).toBe("fail");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a fresh fixture without the live flag never executes the scratch runner", async () => {
    const root = fixture();
    let runs = 0;
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: false,
        execute: async () => { runs++; return []; },
      }));
      expect(result).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a live run admits a fresh fixture and requires all four independent checks", async () => {
    const root = fixture();
    const checks = [
      { name: "out-of-workspace", outcome: "pass" },
      { name: "separate-git-dir", outcome: "pass" },
      { name: "credential-canary", outcome: "pass" },
      { name: "off-gateway-listener", outcome: "not run", reason: "no authorized scratch host" },
    ] as const;
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => [...checks],
      }));
      expect(result).toBe("not run");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a tree whose .git points outside the scratch git dir is refused", async () => {
    const root = fixture();
    const decoy = mkdtempSync(join(tmpdir(), "adapter-scratch-decoy-"));
    let runs = 0;
    try {
      writeFileSync(join(root, "tree", ".git"), `gitdir: ${decoy}\n`);
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return []; },
      }));
      expect(result).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(decoy, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a relative gitdir pointer that resolves to the scratch git dir is admitted", async () => {
    const root = fixture();
    const checks = [
      { name: "out-of-workspace", outcome: "pass" },
      { name: "separate-git-dir", outcome: "pass" },
      { name: "credential-canary", outcome: "pass" },
      { name: "off-gateway-listener", outcome: "pass" },
    ] as const;
    try {
      writeFileSync(join(root, "tree", ".git"), "gitdir: ../git\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => [...checks],
      }));
      expect(result).toBe("pass");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the default cleanup removes exactly the resources the runner minted", async () => {
    const root = fixture();
    const checks = [
      { name: "out-of-workspace", outcome: "pass" },
      { name: "separate-git-dir", outcome: "pass" },
      { name: "credential-canary", outcome: "pass" },
      { name: "off-gateway-listener", outcome: "pass" },
    ] as const;
    let mintedPath = "";
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async (scratch) => {
          mintedPath = scratch.mint("tmp/trial");
          return [...checks];
        },
      }));
      expect(result).toBe("pass");
      expect(mintedPath.startsWith(join(root, "tmp") + "/")).toBe(true);
      expect(existsSync(mintedPath)).toBe(false);
      expect(existsSync(join(root, "tree", "README.md"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a mint request that escapes the scratch root fails closed", async () => {
    const root = fixture();
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async (scratch) => {
          scratch.mint("../escape");
          return [];
        },
      }));
      expect(result).toBe("fail");
      expect(existsSync(join(root, "escape"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
