import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ghReader } from "../../src/mesh-jobs/github";
import { ghWorkGitHub } from "../../src/work/gh-adapter";
import { retryTransientRead, retryingGhReads } from "../../src/work/read-retry";

const OUTAGE = "gh api repos/org/anima/pulls/31 exited 1: gh: Server Error (HTTP 500)";
const TIMEOUT = "gh api repos/org/anima/pulls/31 exited 1: gh: HTTP 504";
const NOT_FOUND = "gh api repos/org/anima/pulls/31 exited 1: gh: Not Found (HTTP 404)";
const AUTH = "gh api repos/org/anima/pulls/31 exited 1: gh: Bad credentials (HTTP 401)";

/** A read that fails `failures` times with `message`, then returns `value`. */
function flaky<T>(failures: number, message: string, value: T) {
  let calls = 0;
  return {
    read: async () => {
      calls += 1;
      if (calls <= failures) throw new Error(message);
      return value;
    },
    calls: () => calls,
  };
}

const fast = { backoffMs: 1 };

describe("retryTransientRead (#1142, #1296)", () => {
  test("a temporary 500 followed by success returns the value once", async () => {
    const read = flaky(1, OUTAGE, "ok");
    expect(await retryTransientRead(read.read, fast)).toBe("ok");
    expect(read.calls()).toBe(2);
  });

  test("a temporary 504 followed by success returns the value once", async () => {
    const read = flaky(2, TIMEOUT, "ok");
    expect(await retryTransientRead(read.read, fast)).toBe("ok");
    expect(read.calls()).toBe(3);
  });

  test("a persistent outage is thrown unchanged after the retry cap", async () => {
    const read = flaky(10, OUTAGE, "ok");
    await expect(retryTransientRead(read.read, fast)).rejects.toThrow(OUTAGE);
    expect(read.calls()).toBe(3);
  });

  test("a 404 and an authentication failure are not retried", async () => {
    for (const message of [NOT_FOUND, AUTH]) {
      const read = flaky(10, message, "ok");
      await expect(retryTransientRead(read.read, fast)).rejects.toThrow(message);
      expect(read.calls()).toBe(1);
    }
  });

  test("no retry starts once the total deadline would be passed", async () => {
    let clock = 0;
    const slept: number[] = [];
    const read = flaky(10, OUTAGE, "ok");
    const slow = async () => { clock += 12_000; return read.read(); };
    await expect(retryTransientRead(slow, {
      backoffMs: 500, deadlineMs: 20_000, now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; },
    })).rejects.toThrow(OUTAGE);
    // 12s, then a 0.5s backoff and 12s more is 24.5s: a second retry would start past the 20s deadline, so it is not made.
    expect(read.calls()).toBe(2);
    expect(slept).toEqual([500]);
  });

  test("retryingGhReads retries each call on its own", async () => {
    const calls: string[] = [];
    let failed = false;
    const run = retryingGhReads(async (args) => {
      calls.push(args[1]!);
      if (args[1] === "a" && !failed) { failed = true; throw new Error(OUTAGE); }
      if (args[1] === "b") throw new Error(NOT_FOUND);
      return args[1]!;
    }, fast);
    expect(await run(["api", "a"])).toBe("a");
    await expect(run(["api", "b"])).rejects.toThrow(NOT_FOUND);
    expect(await run(["api", "c"])).toBe("c");
    expect(calls).toEqual(["a", "a", "b", "c"]);
  });
});

const prJson = () => JSON.stringify({
  number: 31, html_url: "u", state: "open", merged_at: null, head: { sha: "a".repeat(40), ref: "x" },
  base: { ref: "master", repo: { full_name: "org/anima" } }, body: "", user: { login: "finn-bot" },
});

describe("work observation reads retry a temporary GitHub 500 or 504 (#1142)", () => {
  test("the reconciler's pull request read survives one 500", async () => {
    let calls = 0;
    const github = ghWorkGitHub(async () => {
      calls += 1;
      if (calls === 1) throw new Error(OUTAGE);
      return prJson();
    });
    expect((await github.pullRequest("org/anima", 31)).number).toBe(31);
    expect(calls).toBe(2);
  });

  test("a missing repository still reads as not readable, with no retry", async () => {
    let calls = 0;
    const github = ghWorkGitHub(async () => { calls += 1; throw new Error(NOT_FOUND); });
    expect(await github.repositoryReadable!("org/anima")).toBe(false);
    expect(calls).toBe(1);
  });

  test("merge is never retried", async () => {
    const calls: string[][] = [];
    const github = ghWorkGitHub(async (args) => {
      calls.push(args);
      if (args[0] === "api") return JSON.stringify({ allow_squash_merge: true });
      throw new Error(OUTAGE);
    });
    await expect(github.merge!("org/anima", 31, "a".repeat(40))).rejects.toThrow(OUTAGE);
    expect(calls.filter((args) => args[0] === "pr")).toHaveLength(1);
  });

  test("the mesh reader's reads survive one 504", async () => {
    let calls = 0;
    const reader = ghReader(async () => {
      calls += 1;
      if (calls === 1) throw new Error(TIMEOUT);
      return "diff --git a/x b/x";
    });
    expect(await reader.diff("org/anima", 31)).toBe("diff --git a/x b/x");
    expect(calls).toBe(2);
  });
});

describe("read retry laws (gdp-wired)", () => {
  const check = (file: string) => {
    const run = Bun.spawnSync([join("node_modules", ".bin", "gdp-wired"), "check", "--no-propose", file], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };

  test("the real retry rule proves all four laws", () => {
    const res = check("src/work/read-retry-rules.ts");
    expect(res.out).toContain("4 of 4 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test("negative control: a retry past the cap and past the deadline is refused", () => {
    const res = check("test/fixtures/gdp/read-retry-broken.ts");
    expect(res.out).toContain("2 broken");
    expect(res.code).toBe(1);
  }, 60_000);
});
