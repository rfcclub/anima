import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyGitFailure, createReviewerImpact, gitPrivileges, reviewPoster, reviewTreePreparer } from "../../src/mesh-jobs/review-tree";
import type { CodeMapRunRecord } from "../../src/work/code-map-log";
import { DIFF_ONLY_NOTE, withDiffOnlyNote } from "../../src/tools/review-head";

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

  test("private HTTP remote succeeds with a token, refuses bad token, reports missing commit, and never leaks token (#1336)", async () => {
    const bare = join(dir, "private.git");
    git(dir, ["clone", "--bare", source, bare]);
    const validToken = "ghs_SUPER_SECRET_REVIEW_TOKEN_1336";
    const expectedAuth = `Basic ${Buffer.from(`x-access-token:${validToken}`).toString("base64")}`;
    const rawB64 = Buffer.from(`x-access-token:${validToken}`).toString("base64");
    const seenAuth: string[] = [];

    // Minimal Git smart-HTTP server backed by `git-upload-pack --stateless-rpc`.
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        const auth = req.headers.get("authorization") ?? "";
        seenAuth.push(auth);
        const isPrivate = u.pathname.startsWith("/rfcclub/private.git");
        if (isPrivate && auth !== expectedAuth) {
          return new Response("Authentication failed for private repo", {
            status: 401,
            headers: { "WWW-Authenticate": 'Basic realm="GitHub"' },
          });
        }
        if (u.pathname.endsWith("/info/refs") && u.searchParams.get("service") === "git-upload-pack") {
          const proc = Bun.spawn(["git", "upload-pack", "--stateless-rpc", "--advertise-refs", bare], { stdout: "pipe", stderr: "pipe" });
          const body = await new Response(proc.stdout).arrayBuffer();
          await proc.exited;
          const header = "# service=git-upload-pack\n";
          const pkt = (header.length + 4).toString(16).padStart(4, "0") + header + "0000";
          const merged = new Uint8Array(pkt.length + body.byteLength);
          merged.set(Buffer.from(pkt, "utf8"), 0);
          merged.set(new Uint8Array(body), pkt.length);
          return new Response(merged, {
            status: 200,
            headers: { "Content-Type": "application/x-git-upload-pack-advertisement" },
          });
        }
        if (u.pathname.endsWith("/git-upload-pack")) {
          const reqBytes = await req.arrayBuffer();
          const proc = Bun.spawn(["git", "upload-pack", "--stateless-rpc", bare], {
            stdin: new Blob([reqBytes]),
            stdout: "pipe",
            stderr: "pipe",
          });
          const body = await new Response(proc.stdout).arrayBuffer();
          await proc.exited;
          return new Response(body, {
            status: 200,
            headers: { "Content-Type": "application/x-git-upload-pack-result" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const privateUrl = `http://127.0.0.1:${server.port}/rfcclub/private.git`;
      const publicUrl = `http://127.0.0.1:${server.port}/rfcclub/public.git`;

      // 1. Private repo succeeds with valid token and keeps token out of .git/config and logs.
      const errorsOk: string[] = [];
      const preparePrivate = reviewTreePreparer(() => privateUrl, {
        tokenForRepo: async () => validToken,
        authUrlMatch: (url) => url.startsWith(`http://127.0.0.1:${server.port}/`),
        gitAllowProtocol: "https:http:ssh:file",
      });
      const tree = await preparePrivate({ agent: "finn", repo: "rfcclub/private", headSha: head, onError: (m) => errorsOk.push(m) });
      expect(tree).not.toBeNull();
      try {
        expect(git(tree!.dir, ["rev-parse", "HEAD"])).toBe(head);
        const cfg = readFileSync(join(tree!.dir, ".git", "config"), "utf-8");
        expect(cfg).not.toContain(validToken);
        expect(cfg).not.toContain(rawB64);
        expect(cfg).not.toContain("extraheader");
        expect(errorsOk).toEqual([]);
      } finally {
        tree!.dispose();
      }
      expect(seenAuth).toContain(expectedAuth);

      // 2. Refused token logs "authentication refused" and redacts both raw token and base64 header.
      const badToken = "ghs_BAD_SECRET_TOKEN_999";
      const badB64 = Buffer.from(`x-access-token:${badToken}`).toString("base64");
      const authErrors: string[] = [];
      const prepareBad = reviewTreePreparer(() => privateUrl, {
        tokenForRepo: async () => badToken,
        authUrlMatch: (url) => url.startsWith(`http://127.0.0.1:${server.port}/`),
        gitAllowProtocol: "https:http:ssh:file",
      });
      expect(await prepareBad({ agent: "finn", repo: "rfcclub/private", headSha: head, onError: (m) => authErrors.push(m) })).toBeNull();
      expect(authErrors.length).toBeGreaterThan(0);
      expect(authErrors.join(" ")).toContain("authentication refused");
      expect(authErrors.join(" ")).not.toContain(badToken);
      expect(authErrors.join(" ")).not.toContain(badB64);

      // 3. Missing commit logs "commit not found".
      const missingErrors: string[] = [];
      expect(await preparePrivate({ agent: "finn", repo: "rfcclub/private", headSha: "0".repeat(40), onError: (m) => missingErrors.push(m) })).toBeNull();
      expect(missingErrors.join(" ")).toContain("commit not found");

      // 4. Public repo still works without any token.
      const preparePublic = reviewTreePreparer(() => publicUrl, {
        gitAllowProtocol: "https:http:ssh:file",
      });
      const pubTree = await preparePublic({ repo: "rfcclub/public", headSha: head });
      expect(pubTree).not.toBeNull();
      pubTree!.dispose();

      // 5. Default authUrlMatch never sends the GitHub token to a non-github.com URL.
      const noLeakErrors: string[] = [];
      const prepareDefaultAuth = reviewTreePreparer(() => privateUrl, {
        tokenForRepo: async () => validToken,
        gitAllowProtocol: "https:http:ssh:file",
      });
      expect(await prepareDefaultAuth({ agent: "finn", repo: "rfcclub/private", headSha: head, onError: (m) => noLeakErrors.push(m) })).toBeNull();
      expect(noLeakErrors.join(" ")).toContain("authentication refused");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("withDiffOnlyNote appends the host note once when no checkout is available (#1336)", () => {
    const body = "Reviewer: finn\nAPPROVE\nNo findings.";
    expect(withDiffOnlyNote(body, false)).toBe(body);
    expect(withDiffOnlyNote(body, true)).toBe(`${body}\n\n${DIFF_ONLY_NOTE}`);
    const already = `${body}\n\nReviewed from the diff only.`;
    expect(withDiffOnlyNote(already, true)).toBe(already);
  });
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

describe("classifyGitFailure unreadable tree", () => {
  test("a checkout that cannot read the head's tree is reported as a missing commit", () => {
    expect(classifyGitFailure("fatal: unable to read tree (abc123)")).toBe("commit not found");
  });
});

describe("createReviewerImpact logging (#1517)", () => {
  const input = () => ({ repo: "rfcclub/anima", pr: 1, headSha: head, baseRef: "main", tree: dir });

  test("an Error: result leaves one sanitized failure record and no impact", async () => {
    const records: CodeMapRunRecord[] = [];
    const impact = createReviewerImpact(
      { enabled: true, binary: "/x/fovea" },
      { defaultBase: "main", run: async () => "Error: code_map timed out in /Users/someone/secret/tree\nmore", logCodeMap: (r) => records.push(r) },
    );
    expect(await impact(input())).toBeNull();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: "code_map_run", caller: "review-impact", action: "impact", outcome: "error" });
    expect(records[0]!.reason).toContain("timed out");
    expect(records[0]!.reason).not.toContain("/Users");
  });

  test("a thrown run leaves one failure record and no impact", async () => {
    const records: CodeMapRunRecord[] = [];
    const impact = createReviewerImpact(
      { enabled: true, binary: "/x/fovea" },
      { defaultBase: "main", run: async () => { throw new Error("spawn failed"); }, logCodeMap: (r) => records.push(r) },
    );
    expect(await impact(input())).toBeNull();
    expect(records.map((r) => r.outcome)).toEqual(["error"]);
  });

  test("a successful run leaves one record with duration and size", async () => {
    const records: CodeMapRunRecord[] = [];
    const impact = createReviewerImpact(
      { enabled: true, binary: "/x/fovea" },
      { defaultBase: "main", run: async () => "changed: a.ts", logCodeMap: (r) => records.push(r) },
    );
    expect(await impact(input())).toBe("changed: a.ts");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "ok", size: 13 });
    expect(records[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(records[0]!.reason).toBeUndefined();
  });
});
