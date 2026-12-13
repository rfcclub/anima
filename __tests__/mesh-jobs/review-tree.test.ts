import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReviewerImpact, gitPrivileges, reviewPoster, reviewTreePreparer } from "../../src/mesh-jobs/review-tree";

let dir: string;
let source: string;
let head: string;

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "review-tree-test-"));
  source = join(dir, "source");
  mkdirSync(join(source, "src"), { recursive: true });
  writeFileSync(join(source, "src", "work.ts"), "export const marker = \"HEAD_CONTENT\";\n");
  git(source, ["init", "-q", "-b", "main"]);
  git(source, ["-c", "user.email=t@example.test", "-c", "user.name=t", "add", "-A"]);
  git(source, ["-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "-m", "one"]);
  head = git(source, ["rev-parse", "HEAD"]);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("reviewTreePreparer failure reason", () => {
  // A null tree only says "could not be prepared". The reason (which Git step, and its error text) is what lets
  // someone fix it, so the preparer reports it to an optional callback, with any credential in the text redacted.
  test("an unreachable source reports the failing step and Git's message", async () => {
    const reasons: Array<{ step: string; detail: string }> = [];
    const prepare = reviewTreePreparer(() => join(dir, "does-not-exist"), (reason) => reasons.push(reason));
    expect(await prepare({ repo: "owner/name", headSha: head })).toBeNull();
    expect(reasons).toHaveLength(1);
    expect(reasons[0]!.step).toBe("fetch");
    expect(reasons[0]!.detail.length).toBeGreaterThan(0);
  });

  test("a URL credential never appears in the reported detail", async () => {
    const reasons: Array<{ step: string; detail: string }> = [];
    const prepare = reviewTreePreparer(() => "https://x-access-token:ghs_SECRETSECRETSECRET@127.0.0.1:9/none.git", (reason) => reasons.push(reason));
    expect(await prepare({ repo: "owner/name", headSha: head })).toBeNull();
    expect(JSON.stringify(reasons)).not.toContain("ghs_SECRETSECRETSECRET");
  });

  test("a prepared tree reports nothing", async () => {
    const reasons: unknown[] = [];
    const tree = await reviewTreePreparer(() => source, (reason) => reasons.push(reason))({ repo: "owner/name", headSha: head });
    try { expect(tree).not.toBeNull(); expect(reasons).toEqual([]); } finally { tree?.dispose(); }
  });
});

describe("gitPrivileges (#725)", () => {
  // The Git child of the review checkout never inherits an implicit identity. A root host would otherwise let both
  // the fetch and the checkout write anywhere, which voids the read-only guarantee of the tree handed to the turn.
  test("a root host runs Git as nobody, never as root", () => {
    expect(gitPrivileges(0, 0)).toEqual({ uid: 65534, gid: 65534, drop: true });
  });

  test("a host that is not root runs Git as itself", () => {
    expect(gitPrivileges()).toEqual({
      ...(process.getuid ? { uid: process.getuid() } : {}),
      ...(process.getgid ? { gid: process.getgid() } : {}),
      drop: false,
    });
  });
});

describe("reviewTreePreparer (#725)", () => {
  test("checks out exactly the reviewed head from the clone source and disposes it", async () => {
    const prepare = reviewTreePreparer((repo) => {
      expect(repo).toBe("rfcclub/anima");
      return source;
    });
    const tree = await prepare({ repo: "rfcclub/anima", headSha: head });
    expect(tree).not.toBeNull();
    try {
      expect(readFileSync(join(tree!.dir, "src", "work.ts"), "utf-8")).toContain("HEAD_CONTENT");
      expect(git(tree!.dir, ["rev-parse", "HEAD"])).toBe(head);
    } finally {
      tree!.dispose();
    }
    expect(existsSync(tree!.dir)).toBe(false);
  }, 20_000);

  test("a head the source does not have yields no tree instead of throwing", async () => {
    const prepare = reviewTreePreparer(() => source);
    expect(await prepare({ repo: "rfcclub/anima", headSha: "0".repeat(40) })).toBeNull();
    expect(await prepare({ repo: "not a repo", headSha: head })).toBeNull();
    expect(await prepare({ repo: "rfcclub/anima", headSha: "abc1234" })).toBeNull();
  }, 20_000);
});

describe("reviewPoster (#725)", () => {
  test("posts the agent's own text unchanged through the review action", async () => {
    const calls: Array<{ args: Record<string, unknown>; agent: string }> = [];
    const post = reviewPoster((async (args, ctx) => {
      calls.push({ args, agent: ctx.agentName! });
      return JSON.stringify({ status: "ok", event: args.event });
    }) as unknown as typeof import("../../src/tools/github-app").handleGithubTool);
    const body = "Reviewer: jade\nCOMMENT\nFindings: none.";
    await post({ agent: "jade", repo: "rfcclub/anima", pr: 719, headSha: head, event: "COMMENT", body });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.agent).toBe("jade");
    // The review is bound to the job's head: GitHub must not attach a verdict reached on the old checkout to a
    // newer revision of the pull request (#725).
    expect(calls[0]!.args).toEqual({ action: "review", repo: "rfcclub/anima", pr: 719, event: "COMMENT", body, commit_id: head });
  });

  test("a refusal from the GitHub tool is thrown so the job can report it", async () => {
    const post = reviewPoster((async () =>
      JSON.stringify({ status: "error", message: "Error: four-eyes: cannot review a PR authored by the same App" })) as unknown as typeof import("../../src/tools/github-app").handleGithubTool);
    await expect(post({ agent: "jade", repo: "rfcclub/anima", pr: 719, headSha: head, event: "APPROVE", body: "Reviewer: jade\nAPPROVE" }))
      .rejects.toThrow("four-eyes");
  });
});

describe("createReviewerImpact (#278)", () => {
  test("prepares baseRef, runs sandboxed fovea impact with origin/<baseRef>, and fails soft on errors", async () => {
    const prepare = reviewTreePreparer(() => source);
    const tree = await prepare({ repo: "rfcclub/anima", headSha: head, baseRef: "main" });
    expect(tree).not.toBeNull();
    const fxRoot = mkdtempSync(join(tmpdir(), "rev-impact-bin-"));
    const bin = join(fxRoot, "fake-fovea.sh");
    writeFileSync(bin, "#!/bin/sh\nprintf 'IMPACT:%s\\n' \"$*\"\n");
    chmodSync(bin, 0o755);
    const noSbx = join(fxRoot, "no-sbx.sh");
    writeFileSync(noSbx, "#!/bin/sh\nshift 2\nexec \"$@\"\n");
    chmodSync(noSbx, 0o755);
    try {
      expect(git(tree!.dir, ["rev-parse", "--verify", "origin/main"])).toBe(head);

      const impact = createReviewerImpact(
        { enabled: true, binary: bin },
        { defaultBase: "master", sandboxBinary: noSbx, denyReadRoots: [] },
      );
      const out = await impact({ repo: "rfcclub/anima", pr: 719, headSha: head, baseRef: "main", tree: tree!.dir });
      expect(out).toContain("[untrusted code-map output");
      expect(out).toContain("--base origin/main");

      const off = createReviewerImpact({ enabled: false, binary: bin }, { defaultBase: "main", sandboxBinary: noSbx });
      expect(await off({ repo: "rfcclub/anima", pr: 719, headSha: head, tree: tree!.dir })).toBeNull();

      const failing = createReviewerImpact(
        { enabled: true, binary: "/nonexistent/fovea" },
        { defaultBase: "main", sandboxBinary: noSbx, denyReadRoots: [] },
      );
      expect(await failing({ repo: "rfcclub/anima", pr: 719, headSha: head, tree: tree!.dir })).toBeNull();
    } finally {
      tree!.dispose();
      rmSync(fxRoot, { recursive: true, force: true });
    }
  }, 20_000);

  test("resolves slash branch names, packed refs, and prefers PR baseRef over repoBases (#278)", async () => {
    git(source, ["branch", "release/1.0", head]);
    const prepare = reviewTreePreparer(() => source);
    const tree = await prepare({ repo: "rfcclub/anima", headSha: head, baseRef: "release/1.0" });
    expect(tree).not.toBeNull();
    const fxRoot = mkdtempSync(join(tmpdir(), "rev-impact-slash-"));
    const bin = join(fxRoot, "fake-fovea.sh");
    writeFileSync(bin, "#!/bin/sh\nprintf 'IMPACT:%s\\n' \"$*\"\n");
    chmodSync(bin, 0o755);
    const noSbx = join(fxRoot, "no-sbx.sh");
    writeFileSync(noSbx, "#!/bin/sh\nshift 2\nexec \"$@\"\n");
    chmodSync(noSbx, 0o755);
    try {
      git(tree!.dir, ["pack-refs", "--all"]);
      const impact = createReviewerImpact(
        { enabled: true, binary: bin },
        { defaultBase: "main", repoBases: { "rfcclub/anima": "other-base" }, sandboxBinary: noSbx, denyReadRoots: [] },
      );
      const out = await impact({ repo: "rfcclub/anima", pr: 720, headSha: head, baseRef: "release/1.0", tree: tree!.dir });
      expect(out).toContain("--base origin/release/1.0");
      expect(out).not.toContain("other-base");
    } finally {
      tree!.dispose();
      rmSync(fxRoot, { recursive: true, force: true });
    }
  }, 20_000);
});
