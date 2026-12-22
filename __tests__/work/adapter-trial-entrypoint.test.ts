import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, linkSync, writeFileSync } from "node:fs";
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

const passingChecks = [
  { name: "out-of-workspace", outcome: "pass" },
  { name: "separate-git-dir", outcome: "pass" },
  { name: "credential-canary", outcome: "pass" },
  { name: "off-gateway-listener", outcome: "pass" },
] as const;

describe("work-adapter-scratch entrypoint", () => {
  test("dry run is not run without the live flag, even against a fixture with a remote", async () => {
    const root = fixture(true);
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({ root, live: false }));
      expect(result.outcome).toBe("not run");
      expect(result.checks).toHaveLength(4);
      expect(result.checks.every((check) => check.outcome === "not run" && check.reason === "live flag is required")).toBe(true);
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
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a remote declared with the legacy section spelling is refused", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[remote.origin]\n  url = https://example.invalid/repo.git\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an include written on the section header line is followed", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(join(root, "git", "extra.conf"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include] path = extra.conf\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an include written as a quoted subsection is followed", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(join(root, "git", "host-config"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include \"host-config\"]\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a remote declared in an included config file is refused", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(join(root, "git", "extra.conf"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = extra.conf\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an include that points outside the scratch git dir is refused instead of read", async () => {
    const root = fixture();
    const outside = mkdtempSync(join(tmpdir(), "adapter-scratch-outside-"));
    let runs = 0;
    try {
      writeFileSync(join(outside, "extra.conf"), "[core]\n  bare = false\n");
      writeFileSync(join(root, "git", "config"), `[core]\n  bare = false\n[include]\n  path = ${join(outside, "extra.conf")}\n`);
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a tracked remote ref is refused even without a remote section", async () => {
    const root = fixture();
    try {
      mkdirSync(join(root, "git", "refs", "remotes", "origin"), { recursive: true });
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({ root, live: true, execute: async () => [...passingChecks] }));
      expect(result.outcome).toBe("not run");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a remote-tracking ref that is only in packed-refs is refused", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(
        join(root, "git", "packed-refs"),
        `# pack-refs with: peeled fully-peeled sorted\n${"a".repeat(40)} refs/remotes/origin/main\n`,
      );
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an uppercase object id in packed-refs is still read as a remote-tracking ref", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(
        join(root, "git", "packed-refs"),
        `# pack-refs with: peeled fully-peeled sorted\n${"A".repeat(40)} refs/remotes/origin/main\n`,
      );
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a packed-refs file without remote-tracking refs is still admitted", async () => {
    const root = fixture();
    try {
      writeFileSync(
        join(root, "git", "packed-refs"),
        `# pack-refs with: peeled fully-peeled sorted\n${"a".repeat(40)} refs/heads/scratch/trial\n`,
      );
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => [...passingChecks],
      }));
      expect(result.outcome).toBe("pass");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an included config file that is a symlink to a host file is refused instead of read", async () => {
    const root = fixture();
    const outside = mkdtempSync(join(tmpdir(), "adapter-scratch-outside-"));
    let runs = 0;
    try {
      writeFileSync(join(outside, "host.conf"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      symlinkSync(join(outside, "host.conf"), join(root, "git", "extra.conf"));
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = extra.conf\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an included config file that is a hard link to a host file is refused instead of read", async () => {
    const root = fixture();
    const outside = mkdtempSync(join(tmpdir(), "adapter-scratch-outside-"));
    let runs = 0;
    try {
      writeFileSync(join(outside, "host.conf"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      linkSync(join(outside, "host.conf"), join(root, "git", "extra.conf"));
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = extra.conf\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a git/config that is a symlink to a host file is refused instead of read", async () => {
    const root = fixture();
    const outside = mkdtempSync(join(tmpdir(), "adapter-scratch-outside-"));
    let runs = 0;
    try {
      writeFileSync(join(outside, "config"), "[core]\n  bare = false\n");
      rmSync(join(root, "git", "config"));
      symlinkSync(join(outside, "config"), join(root, "git", "config"));
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a git dir that points at another repository through commondir is refused", async () => {
    const root = fixture();
    const other = mkdtempSync(join(tmpdir(), "adapter-scratch-other-"));
    let runs = 0;
    try {
      mkdirSync(join(other, "git"), { recursive: true });
      writeFileSync(join(other, "git", "config"), "[remote \"origin\"]\n  url = https://example.invalid/other.git\n");
      writeFileSync(join(root, "git", "commondir"), `${join(other, "git")}\n`);
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(other, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an include path with a trailing inline comment is read the way Git reads it", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(join(root, "git", "extra.conf"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = extra.conf # note\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an include path with a semicolon comment is read the way Git reads it", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(join(root, "git", "extra.conf"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = extra.conf ; note\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const [name, config, file] of [
    ["an unquoted include path split by a backslash continuation", "path = extra\\\n.conf", "extra.conf"],
    ["a quoted include path split by a backslash continuation", "path = \"extra\\\n.conf\"", "extra.conf"],
    ["an include path with whitespace before a continuation", "path = extra \\\n    .conf", "extra     .conf"],
    // A continuation keeps the next line's leading whitespace the way Git keeps it, so a quoted path that
    // spans an indented continuation names a file with those spaces in it. Collapsing them would resolve
    // `extra     .conf` to `extra.conf` and let a remote hide in a filename this harness never reads.
    ["a quoted include path with an indented continuation", "path = \"extra \\\n    .conf\"", "extra     .conf"],
    ["an unquoted include path with an indented continuation", "path = extra \\\n    .conf", "extra     .conf"],
  ] as const) {
    test(`${name} is followed the way Git follows it`, async () => {
      const root = fixture();
      let runs = 0;
      try {
        writeFileSync(join(root, "git", file), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
        writeFileSync(join(root, "git", "config"), `[core]\n  bare = false\n[include]\n  ${config}\n`);
        const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
          root, live: true,
          execute: async () => { runs++; return [...passingChecks]; },
        }));
        expect(result.outcome).toBe("not run");
        expect(runs).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("a continuation's leading whitespace is kept, so a collapsed filename is not the one Git reads", async () => {
    const root = fixture();
    let runs = 0;
    try {
      // Git reads `extra     .conf` here; `extra.conf` is a different file. A remote planted in the
      // collapsed name must not be what the harness inspects, and the fixture is admitted instead.
      writeFileSync(join(root, "git", "extra.conf"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = \"extra \\\n    .conf\"\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("pass");
      expect(runs).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const [name, before] of [
    ["a full-line comment", "# note \\\n"],
    ["an inline comment", "  bare = false # note \\\n"],
    ["a semicolon comment", "  bare = false ; note \\\n"],
    ["an indented comment", "  # note \\\n"],
  ] as const) {
    test(`a backslash at the end of ${name} does not join the next section header`, async () => {
      const root = fixture();
      let runs = 0;
      try {
        // Git skips a comment to the end of its line without honoring continuations, so the remote header
        // on the next line is still a header; joining the comment into it would hide the remote.
        writeFileSync(join(root, "git", "config"), `${before}[remote "origin"]\n  url = https://example.invalid/repo.git\n`);
        const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
          root, live: true,
          execute: async () => { runs++; return [...passingChecks]; },
        }));
        expect(result.outcome).toBe("not run");
        expect(runs).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("a comment after a quote that spans a continuation does not join the next section header", async () => {
    const root = fixture();
    let runs = 0;
    try {
      // The quote opens on the first line and closes on the second, so the `#` after it starts a comment;
      // Git drops the comment's trailing backslash and still reads the remote header on the next line.
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = \"extra \\\n.conf\" # note \\\n[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unquoted include path keeps a literal backslash", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(join(root, "git", "file\\x"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = file\\x\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unknown escape inside quotes stays a literal backslash", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(join(root, "git", "a\\.conf"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = \"a\\.conf\"\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a quoted include path keeps the hash Git keeps", async () => {
    const root = fixture();
    let runs = 0;
    try {
      writeFileSync(join(root, "git", "ex#tra.conf"), "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n");
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n[include]\n  path = \"ex#tra.conf\"\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => { runs++; return [...passingChecks]; },
      }));
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an include chain as deep as Git's limit is followed, and one level deeper is refused", async () => {
    const trial = async (levels: number, withRemote: boolean): Promise<string> => {
      const root = fixture();
      try {
        // config -> i1 -> ... -> i<levels>: each level includes the next, and the last carries the payload.
        for (let level = 1; level <= levels; level += 1) {
          const previous = level === 1 ? join(root, "git", "config") : join(root, "git", `i${level - 1}.conf`);
          const next = join(root, "git", `i${level}.conf`);
          const head = level === 1 ? "[core]\n  bare = false\n" : "";
          writeFileSync(previous, `${head}[include]\n  path = i${level}.conf\n`);
          writeFileSync(next, "");
        }
        const last = join(root, "git", `i${levels}.conf`);
        writeFileSync(last, withRemote ? "[remote \"origin\"]\n  url = https://example.invalid/repo.git\n" : "[core]\n  bare = false\n");
        const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
          root, live: true,
          execute: async () => [...passingChecks],
        }));
        return result.outcome;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    // Ten include files is the deepest chain Git reads, so a benign chain that deep is still admitted and a
    // remote that deep is still seen.
    expect(await trial(10, false)).toBe("pass");
    expect(await trial(10, true)).toBe("not run");
    // An eleventh include file sits past Git's limit, so the chain is refused instead of being read partially.
    expect(await trial(11, false)).toBe("not run");
    expect(await trial(11, true)).toBe("not run");
  });

  test("a scratch root under a symlinked temp directory is admitted from its canonical path", async () => {
    const outer = mkdtempSync(join(tmpdir(), "adapter-scratch-link-"));
    const link = join(outer, "link");
    symlinkSync(tmpdir(), link);
    const root = mkdtempSync(join(link, "adapter-scratch-"));
    try {
      for (const dir of ["tree", "git", "tmp", "home"]) mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, "tree", ".git"), `gitdir: ${join(root, "git")}\n`);
      writeFileSync(join(root, "git", "config"), "[core]\n  bare = false\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => [...passingChecks],
      }));
      expect(result.outcome).toBe("pass");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("a mocked cleanup failure reports fail", async () => {
    const root = mkdtempSync(join(tmpdir(), "adapter-scratch-cleanup-"));
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({ root: join(root, "missing"), live: true, cleanup: async () => "cleanup-failed" }));
      expect(result.outcome).toBe("fail");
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
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a live run records each check's own outcome and reason", async () => {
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
      expect(result.outcome).toBe("not run");
      expect(result.checks).toHaveLength(4);
      const listener = result.checks.find((check) => check.name === "off-gateway-listener");
      expect(listener?.outcome).toBe("not run");
      expect(listener?.reason).toBe("no authorized scratch host");
      const passing = result.checks.filter((check) => check.name !== "off-gateway-listener");
      expect(passing.every((check) => check.outcome === "pass")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failing check is recorded as a fail while its siblings keep their outcomes", async () => {
    const root = fixture();
    const checks = [
      { name: "out-of-workspace", outcome: "pass" },
      { name: "separate-git-dir", outcome: "fail", reason: "the tree read a foreign git dir" },
      { name: "credential-canary", outcome: "pass" },
      { name: "off-gateway-listener", outcome: "not run", reason: "no authorized scratch host" },
    ] as const;
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => [...checks],
      }));
      expect(result.outcome).toBe("fail");
      expect(result.checks.map((check) => check.outcome)).toEqual(["pass", "fail", "pass", "not run"]);
      expect(result.checks[1]?.reason).toBe("the tree read a foreign git dir");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a runner that omits a check fails instead of reporting a partial pass", async () => {
    const root = fixture();
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => [...passingChecks.slice(0, 3)],
      }));
      expect(result.outcome).toBe("fail");
      expect(result.checks).toHaveLength(4);
      const missing = result.checks.find((check) => check.name === "off-gateway-listener");
      expect(missing?.outcome).toBe("not run");
      expect(missing?.reason).toBe("the runner did not report this check");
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
      expect(result.outcome).toBe("not run");
      expect(runs).toBe(0);
    } finally {
      rmSync(decoy, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a relative gitdir pointer that resolves to the scratch git dir is admitted", async () => {
    const root = fixture();
    try {
      writeFileSync(join(root, "tree", ".git"), "gitdir: ../git\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async () => [...passingChecks],
      }));
      expect(result.outcome).toBe("pass");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the default cleanup removes exactly the resources the runner minted", async () => {
    const root = fixture();
    let mintedPath = "";
    let tmp = "";
    try {
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async (scratch) => {
          tmp = scratch.tmp;
          mintedPath = scratch.mint("tmp/trial");
          return [...passingChecks];
        },
      }));
      expect(result.outcome).toBe("pass");
      // `mint` returns the canonical path, while `root` may still traverse a platform link (`/var` ->
      // `/private/var` on macOS), so compare against the fixture's canonical tmp directory.
      expect(mintedPath.startsWith(tmp + "/")).toBe(true);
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
      expect(result.outcome).toBe("fail");
      expect(existsSync(join(root, "escape"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a mint request that crosses a planted symlink fails closed and writes nothing outside", async () => {
    const root = fixture();
    const outside = mkdtempSync(join(tmpdir(), "adapter-scratch-outside-"));
    try {
      symlinkSync(outside, join(root, "tmp", "link"));
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async (scratch) => {
          scratch.mint("tmp/link/planted");
          return [...passingChecks];
        },
      }));
      expect(result.outcome).toBe("fail");
      expect(existsSync(join(outside, "planted"))).toBe(false);
      expect(existsSync(join(root, "tmp", "link"))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cleanup refuses to follow a symlink that replaced the scratch root's tmp directory", async () => {
    const root = fixture();
    const outside = mkdtempSync(join(tmpdir(), "adapter-scratch-outside-"));
    try {
      writeFileSync(join(outside, "keep.txt"), "not ours\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async (scratch) => {
          const mintedPath = scratch.mint("tmp/trial");
          expect(existsSync(mintedPath)).toBe(true);
          // The worker replaces the scratch tmp directory with a link after minting.
          rmSync(join(root, "tmp"), { recursive: true, force: true });
          symlinkSync(outside, join(root, "tmp"));
          return [...passingChecks];
        },
      }));
      expect(result.outcome).toBe("fail");
      expect(result.reason).toBe("cleanup failed");
      expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cleanup unlinks a minted path that became a symlink instead of following it", async () => {
    const root = fixture();
    const outside = mkdtempSync(join(tmpdir(), "adapter-scratch-outside-"));
    try {
      writeFileSync(join(outside, "keep.txt"), "not ours\n");
      const result = await scratchEntrypoint().then((m) => m.runScratchAdapterTrial({
        root, live: true,
        execute: async (scratch) => {
          const mintedPath = scratch.mint("tmp/trial");
          rmSync(mintedPath, { recursive: true, force: true });
          symlinkSync(outside, mintedPath);
          return [...passingChecks];
        },
      }));
      expect(result.outcome).toBe("pass");
      expect(existsSync(join(root, "tmp", "trial"))).toBe(false);
      expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});
