import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrderGitCheckpointCommit } from "../../src/work/order-production";
import { prepareOrderWorkspace, saveOrderCommit, type OrderWorkspace } from "../../src/work/order-workspace";
import { sandboxCommand, WORK_COMMIT_IDENTITY } from "../../src/work/sandbox";
import { stageBranchForPush, stagedCommit } from "../../src/work/workspace";

// An order agent works inside a write sandbox whose only writable root is its order directory. Its tree has to be a
// repository it can commit and merge in there, and the publisher has to be able to stage its branch.

let dir: string;
let origin: string;
let seed: string;
let workRootBase: string;

const env = () => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: dir,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test Author",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
});

function git(cwd: string, args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, env: env() });
  if (p.exitCode !== 0) throw new Error("git " + args.join(" ") + ": " + p.stderr.toString());
  return p.stdout.toString().trim();
}

/** Runs a command the way the agent's shell does: only the order directory is writable. */
function inSandbox(ws: OrderWorkspace, args: string[]): { ok: boolean; err: string } {
  const p = Bun.spawnSync(sandboxCommand({ writableRoots: [ws.root] }, ["git", ...args]), { cwd: ws.tree, env: env() });
  return { ok: p.exitCode === 0, err: p.stderr.toString() };
}

const prepare = (orderId: string, branch = "work/11-fix") =>
  prepareOrderWorkspace({ workRootBase, orderId, repo: "org/anima", source: origin, branch, base: "master" });

function commitFile(cwd: string, name: string, text: string): string {
  writeFileSync(join(cwd, name), text);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", name]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-sbx-"));
  origin = join(dir, "origin.git");
  seed = join(dir, "seed");
  workRootBase = join(dir, "work-root");
  mkdirSync(seed, { recursive: true });
  mkdirSync(workRootBase, { recursive: true });
  git(seed, ["init", "-q", "-b", "master"]);
  commitFile(seed, "README.md", "seed\n");
  git(dir, ["clone", "-q", "--bare", seed, origin]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("order workspace inside the sandbox", () => {
  test("the agent can commit and merge the base branch", () => {
    const ws = prepare("ord_aaaaaaaaaa");
    writeFileSync(join(ws.tree, "mine.txt"), "mine\n");
    expect(inSandbox(ws, ["add", "mine.txt"])).toEqual({ ok: true, err: "" });
    expect(inSandbox(ws, ["commit", "-q", "-m", "mine"]).ok).toBe(true);

    commitFile(seed, "other.txt", "base moved\n");
    git(seed, ["push", "-q", origin, "master"]);
    const next = prepare("ord_bbbbbbbbbb", "work/12-other");
    expect(inSandbox(next, ["merge", "--no-edit", "-q", "origin/master"]).ok).toBe(true);
  });

  test("the publisher can stage the branch", () => {
    const ws = prepare("ord_cccccccccc");
    const sha = commitFile(ws.tree, "fix.txt", "fix\n");
    expect(stagedCommit(stageBranchForPush({ root: ws.root, branch: ws.branch }))).toBe(sha);
  });

  test("a continuation order starts from the progress of the one before it", async () => {
    const ws = prepare("ord_dddddddddd");
    writeFileSync(join(ws.tree, "half.txt"), "half done\n");
    const saved = await createOrderGitCheckpointCommit()({ order: { orderId: "ord_dddddddddd" } as never, workspace: ws });
    expect(saved.committed).toBe(true);
    expect(saveOrderCommit({ sharedObjectStore: ws.sharedObjectStore, root: ws.root, home: ws.home, ref: "refs/heads/" + ws.branch }).ok).toBe(true);
    const next = prepare("ord_eeeeeeeeee");
    expect(git(next.tree, ["rev-parse", "HEAD"])).toBe(saved.sha!);
    expect(readFileSync(join(next.tree, "half.txt"), "utf-8")).toBe("half done\n");
    expect(git(next.tree, ["log", "-1", "--format=%ae"])).toBe(WORK_COMMIT_IDENTITY.email);
  });

  test("an existing pull request branch is checked out while an older workspace still holds it", () => {
    git(seed, ["checkout", "-q", "-b", "work/13-pr"]);
    const prSha = commitFile(seed, "PR.txt", "pr\n");
    git(seed, ["push", "-q", origin, "work/13-pr"]);
    prepare("ord_ffffffffff", "work/13-pr");
    const second = prepare("ord_gggggggggg", "work/13-pr");
    expect(git(second.tree, ["rev-parse", "HEAD"])).toBe(prSha);
  });

  test("the host checkpoint runs a repository filter only inside the sandbox", async () => {
    const ws = prepare("ord_hhhhhhhhhh");
    const outside = join(dir, "outside");
    mkdirSync(outside);
    git(ws.tree, ["config", "filter.x.clean", "touch " + join(outside, "ran") + "; cat"]);
    writeFileSync(join(ws.tree, ".gitattributes"), "*.txt filter=x\n");
    writeFileSync(join(ws.tree, "a.txt"), "a\n");
    await createOrderGitCheckpointCommit()({ order: { orderId: "ord_hhhhhhhhhh" } as never, workspace: ws }).catch(() => {});
    expect(existsSync(join(outside, "ran"))).toBe(false);
  });
});
