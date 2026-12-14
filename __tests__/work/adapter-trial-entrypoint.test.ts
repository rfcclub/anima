import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
});
