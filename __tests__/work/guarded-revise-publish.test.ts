import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetGithubTokenCache, handleGithubTool, type GithubDeps } from "../../src/tools/github-app";
import { createHostPublish } from "../../src/work/publish-host";
import { createPublisher } from "../../src/work/publish";
import type { WorkRecord } from "../../src/work/store";

// Real local Git transports exercise server-side ref comparison; neither GitHub nor a live store is contacted.
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
let tmp: string;
let tree: string;
let remote: string;
let root: string;
let base: string;
let work: WorkRecord;
let beforePush: (() => void) | undefined;
let losePushResponse: boolean;
let pushArgs: string[][];

const env = () => ({ ...process.env, HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: env(), stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const commit = (cwd: string, message: string) => git(cwd, "-c", "user.name=Fixture", "-c", "user.email=" + "fixture" + "@" + "example.invalid", "commit", "-qm", message);
const branchRef = () => `refs/heads/${work.branch}`;
const remoteHead = () => git(remote, "rev-parse", branchRef());

beforeEach(() => {
  _resetGithubTokenCache();
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "guarded-revise-")));
  const seed = join(tmp, "seed");
  remote = join(tmp, "remote.git");
  root = join(tmp, "work", "w0123456");
  tree = join(root, "tree");
  mkdirSync(seed); mkdirSync(join(tmp, "work"));
  git(seed, "init", "-q"); git(seed, "init", "--bare", "-q", remote);
  writeFileSync(join(seed, "base.txt"), "base\n"); git(seed, "add", "."); commit(seed, "base");
  base = git(seed, "rev-parse", "HEAD");
  git(tmp, "clone", "-q", "--separate-git-dir", join(root, "git"), seed, tree);
  git(tree, "checkout", "-qb", "work/7-w0123456");
  work = { workId: "w0123456", repo: "rfcclub/anima", issue: 7, branch: "work/7-w0123456", root, author: "finn",
    execMsUsed: 0, sessionsUsed: 0, caps: { maxSessions: 9, maxIterationsPerSession: 40, sessionWallMs: 600_000, workWallMs: 1_800_000 } } as unknown as WorkRecord;
  git(tree, "push", "-q", remote, `${base}:${branchRef()}`);
  beforePush = undefined;
  losePushResponse = false;
  pushArgs = [];
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function reviewedCommit(): string {
  writeFileSync(join(tree, "reviewed.txt"), "reviewed\n"); git(tree, "add", "."); commit(tree, "reviewed");
  return git(tree, "rev-parse", "HEAD");
}
function dirtyChanges(): void {
  mkdirSync(join(tree, "src")); mkdirSync(join(tree, "__tests__"));
  writeFileSync(join(tree, "src", "x.ts"), "export const x = 1;\n");
  writeFileSync(join(tree, "__tests__", "x.test.ts"), "// fixture\n");
}
function githubDeps(): Partial<GithubDeps> {
  return {
      readKeyPem: () => key,
      now: () => 1_800_000_000_000,
      appendLog: () => {},
      fetch: (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/repos/rfcclub/anima/installation")) return Response.json({ id: 111 });
        if (String(url).endsWith("/app/installations/111/access_tokens") && init?.method === "POST") {
          return Response.json({ token: "not-a-real-token", expires_at: new Date(1_800_003_600_000).toISOString() });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
      runGit: async (args, opts) => {
        const local = args.map((arg) => arg === "https://github.com/rfcclub/anima.git" ? remote : arg);
        if (args.includes("push")) { pushArgs.push(args); beforePush?.(); }
        const result = spawnSync("git", local, { cwd: opts.cwd, env: { ...env(), ...opts.env }, encoding: "utf8" });
        if (args.includes("push") && result.status === 0 && losePushResponse) {
          losePushResponse = false;
          return { code: 1, out: "simulated lost push response" };
        }
        return { code: result.status ?? 1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
      },
  };
}
function host() {
  const publisher = createPublisher({ base: "master", githubDeps: githubDeps() });
  return createHostPublish({ baseSha: () => base, publisher, runTests: async () => ({ ok: true, output: "1 pass\n" }) });
}
async function guardedPush(expectedHead: string) {
  return handleGithubTool({ action: "push", repo: work.repo, branch: work.branch, dir: tree, expectedHead }, {
    agentName: "finn", cwd: tree, policy: { allowedTools: ["anima_github"], allowedRoots: [tmp], readOnlyRoots: [] }, deps: githubDeps(),
  });
}
async function publish(prHead: string) {
  dirtyChanges();
  return host()({ work: { ...work, prHead }, kind: "revise", stopCause: "deadline", guard: async () => {},
    issue: { title: "Fixture", body: "bun test __tests__/x.test.ts\n" } });
}

const gitTest = (name: string, fn: () => Promise<void>) => test(name, fn, 30_000);

describe("host revise publish binds the remote branch", () => {
  gitTest("a changed staging ref cannot substitute a revise commit before inspection", async () => {
    dirtyChanges();
    let guardCalls = 0;
    let substituted = "";
    const result = await host()({ work: { ...work, prHead: base }, kind: "revise", stopCause: "deadline",
      guard: async () => {
        if (++guardCalls !== 3) return;
        const bare = `${root}.push.git`;
        const intended = git(bare, "rev-parse", branchRef());
        const oldTree = git(bare, "rev-parse", `${base}^{tree}`);
        substituted = git(bare, "-c", "user.name=Fixture", "-c", "user.email=" + "fixture" + "@" + "example.invalid",
          "commit-tree", oldTree, "-p", base, "-m", "substituted sibling");
        git(bare, "update-ref", branchRef(), substituted, intended);
      },
      issue: { title: "Fixture", body: "bun test __tests__/x.test.ts\n" } });
    expect(substituted).not.toBe("");
    expect(result.published).toBe(false);
    expect(pushArgs).toHaveLength(0);
    expect(remoteHead()).toBe(base);
  });

  gitTest("a staging ref changed after inspection cannot redirect a start-work push", async () => {
    dirtyChanges();
    let intended = "";
    let substituted = "";
    beforePush = () => {
      const bare = `${root}.push.git`;
      intended = git(bare, "rev-parse", branchRef());
      const treeHash = git(bare, "rev-parse", `${intended}^{tree}`);
      substituted = git(bare, "-c", "user.name=Fixture", "-c", "user.email=" + "fixture" + "@" + "example.invalid",
        "commit-tree", treeHash, "-p", base, "-p", intended, "-m", "substituted merge");
      git(bare, "update-ref", branchRef(), substituted, intended);
    };
    await host()({ work, kind: "start-work", stopCause: "deadline", guard: async () => {},
      issue: { title: "Fixture", body: "bun test __tests__/x.test.ts\n" } });
    expect(intended).not.toBe("");
    expect(substituted).not.toBe(intended);
    expect(remoteHead()).toBe(intended);
    expect(pushArgs[0]).not.toContain(`--force-with-lease=${branchRef()}:${base}`);
  });

  gitTest("a start-work push can create a new remote branch with the pinned commit", async () => {
    git(remote, "update-ref", "-d", branchRef());
    dirtyChanges();
    const result = await host()({ work, kind: "start-work", stopCause: "deadline", guard: async () => {},
      issue: { title: "Fixture", body: "bun test __tests__/x.test.ts\n" } });
    expect(pushArgs).toHaveLength(1);
    expect(pushArgs[0]!.at(-1)).toBe(`${remoteHead()}:${branchRef()}`);
    expect(pushArgs[0]!.some((arg) => arg.startsWith("--force"))).toBe(false);
    // The fake GitHub server refuses PR creation after the branch has been pushed.
    expect(result.published).toBe(false);
    if (!result.published) expect(result.pushed).toBe(true);
  });

  gitTest("a malformed host commit pin is refused", async () => {
    const result = await handleGithubTool({ action: "push", repo: work.repo, branch: work.branch, dir: tree, expectedCommit: "not-a-commit" }, {
      agentName: "finn", cwd: tree, policy: { allowedTools: ["anima_github"], allowedRoots: [tmp], readOnlyRoots: [] }, deps: githubDeps(),
    });
    expect(result).toContain("invalid expected commit");
    expect(pushArgs).toHaveLength(0);
    expect(remoteHead()).toBe(base);
  });

  gitTest("a matching destination accepts the host commit", async () => {
    const reviewed = reviewedCommit(); git(tree, "push", "-q", remote, `HEAD:${branchRef()}`);
    const result = await publish(reviewed);
    expect(result.published).toBe(true);
    expect(git(remote, "rev-parse", `${remoteHead()}^`)).toBe(reviewed);
    expect(pushArgs[0]).toContain(`--force-with-lease=${branchRef()}:${reviewed}`);
    expect(pushArgs[0]!.some((arg) => arg === "--force" || arg.startsWith("+"))).toBe(false);
    expect(pushArgs[0]!.at(-1)).toBe(`${remoteHead()}:${branchRef()}`);
  });

  gitTest("a lost pre-push guard prevents any push and leaves the remote unchanged", async () => {
    const reviewed = reviewedCommit(); git(tree, "push", "-q", remote, `HEAD:${branchRef()}`);
    dirtyChanges();
    let guardCalls = 0;
    const run = host()({ work: { ...work, prHead: reviewed }, kind: "revise", stopCause: "deadline",
      guard: async () => { if (++guardCalls === 3) throw new Error("lease expired"); },
      issue: { title: "Fixture", body: "bun test __tests__/x.test.ts\n" } });
    await expect(run).rejects.toThrow("lease expired");
    expect(guardCalls).toBe(3);
    expect(pushArgs).toHaveLength(0);
    expect(remoteHead()).toBe(reviewed);
  });

  gitTest("a valid expected head does not authorize a refused branch", async () => {
    reviewedCommit(); // A valid one-parent candidate would pass the head guard if the branch were allowed.
    const protectedRef = "refs/heads/master";
    const refExists = () => spawnSync("git", ["show-ref", "--verify", "--quiet", protectedRef], { cwd: remote, env: env() }).status === 0;
    expect(refExists()).toBe(false);
    const result = await handleGithubTool({ action: "push", repo: work.repo, branch: "master", dir: tree, expectedHead: base }, {
      agentName: "finn", cwd: tree, policy: { allowedTools: ["anima_github"], allowedRoots: [tmp], readOnlyRoots: [] }, deps: githubDeps(),
    });
    expect(result).toContain("branch not allowed");
    expect(pushArgs).toHaveLength(0);
    expect(refExists()).toBe(false);
    expect(remoteHead()).toBe(base);
  });

  gitTest("a rewound destination is not moved to the recorded later head", async () => {
    const reviewed = reviewedCommit();
    expect(remoteHead()).toBe(base);
    const result = await publish(reviewed);
    expect(result.published).toBe(false);
    expect(remoteHead()).toBe(base);
  });

  gitTest("an advanced destination is not overwritten", async () => {
    const reviewed = reviewedCommit();
    writeFileSync(join(tree, "later.txt"), "later\n"); git(tree, "add", "."); commit(tree, "later");
    const later = git(tree, "rev-parse", "HEAD"); git(tree, "push", "-q", remote, `HEAD:${branchRef()}`);
    git(tree, "reset", "--hard", "-q", reviewed);
    const result = await publish(reviewed);
    expect(result.published).toBe(false);
    expect(remoteHead()).toBe(later);
  });

  gitTest("a branch rewound immediately before the push stays at the new head", async () => {
    const reviewed = reviewedCommit(); git(tree, "push", "-q", remote, `HEAD:${branchRef()}`);
    beforePush = () => { git(remote, "update-ref", branchRef(), base, reviewed); };
    const result = await publish(reviewed);
    expect(pushArgs).toHaveLength(1);
    expect(result.published).toBe(false);
    expect(remoteHead()).toBe(base);
  });

  gitTest("a branch advanced immediately before the push stays at the new head", async () => {
    const reviewed = reviewedCommit(); git(tree, "push", "-q", remote, `HEAD:${branchRef()}`);
    writeFileSync(join(tree, "later.txt"), "later\n"); git(tree, "add", "."); commit(tree, "later");
    const later = git(tree, "rev-parse", "HEAD");
    git(tree, "push", "-q", remote, `${later}:refs/heads/fixture/advance`);
    git(tree, "reset", "--hard", "-q", reviewed);
    beforePush = () => { git(remote, "update-ref", branchRef(), later, reviewed); };
    const result = await publish(reviewed);
    expect(pushArgs).toHaveLength(1);
    expect(result.published).toBe(false);
    expect(remoteHead()).toBe(later);
  });

  gitTest("a lost response after a successful push cannot overwrite the landed commit on retry", async () => {
    const reviewed = reviewedCommit(); git(tree, "push", "-q", remote, `HEAD:${branchRef()}`);
    losePushResponse = true;
    const first = await publish(reviewed);
    expect(first.published).toBe(false);
    const landed = remoteHead();
    expect(landed).not.toBe(reviewed);
    // commit-tree uses the current timestamp, so force a later second to exercise a different retry SHA.
    await Bun.sleep(1_100);
    const retry = await host()({ work: { ...work, prHead: reviewed }, kind: "revise", stopCause: "deadline",
      guard: async () => {}, issue: { title: "Fixture", body: "bun test __tests__/x.test.ts\n" } });
    const retryHead = git(`${root}.push.git`, "rev-parse", branchRef());
    expect(retryHead).not.toBe(landed);
    expect(retry.published).toBe(false);
    expect(pushArgs).toHaveLength(2);
    expect(remoteHead()).toBe(landed);
  });

  gitTest("a malformed expected head cannot turn a regular push into a guarded one", async () => {
    reviewedCommit();
    const result = await guardedPush("not-a-commit");
    expect(result).toContain("Error");
    expect(pushArgs).toHaveLength(0);
    expect(remoteHead()).toBe(base);
  });

  gitTest("a multi-parent commit cannot pass the guarded single-parent rule", async () => {
    const later = reviewedCommit();
    const treeHash = git(tree, "rev-parse", `${later}^{tree}`);
    const merge = git(tree, "-c", "user.name=Fixture", "-c", "user.email=" + "fixture" + "@" + "example.invalid",
      "commit-tree", treeHash, "-p", later, "-p", base, "-m", "merge");
    git(tree, "reset", "--hard", "-q", merge);
    const result = await guardedPush(base);
    expect(result).toContain("Error");
    expect(pushArgs).toHaveLength(0);
    expect(remoteHead()).toBe(base);
  });

  gitTest("a root commit cannot pass the guarded single-parent rule", async () => {
    const treeHash = git(tree, "rev-parse", `${base}^{tree}`);
    const rootCommit = git(tree, "-c", "user.name=Fixture", "-c", "user.email=" + "fixture" + "@" + "example.invalid",
      "commit-tree", treeHash, "-m", "unrelated root");
    git(tree, "reset", "--hard", "-q", rootCommit);
    const result = await guardedPush(base);
    expect(result).toContain("Error");
    expect(pushArgs).toHaveLength(0);
    expect(remoteHead()).toBe(base);
  });

  gitTest("a replacement commit cannot conceal a different raw parent", async () => {
    const later = reviewedCommit();
    writeFileSync(join(tree, "another.txt"), "another\n"); git(tree, "add", "."); commit(tree, "another");
    const proposed = git(tree, "rev-parse", "HEAD");
    git(tree, "-c", "user.name=Fixture", "-c", "user.email=" + "fixture" + "@" + "example.invalid", "replace", "--graft", proposed, base);
    expect(git(tree, "cat-file", "commit", proposed)).toContain(`parent ${base}`);
    expect(git(tree, "--no-replace-objects", "cat-file", "commit", proposed)).toContain(`parent ${later}`);
    const result = await guardedPush(base);
    expect(result).toContain("Error");
    expect(pushArgs).toHaveLength(0);
    expect(remoteHead()).toBe(base);
  });
});
