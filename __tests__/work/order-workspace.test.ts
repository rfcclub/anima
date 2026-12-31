import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkOrdersArgs, runWorkOrdersCommand } from "../../src/work/order-cli";
import { WorkOrderQueue } from "../../src/work/order-queue";
import {
  cleanupFinishedOrderWorktrees,
  ensureSharedObjectStore,
  orderTreeContains,
  orderTreeHead,
  prepareOrderWorkspace,
  saveOrderCommit,
  sharedObjectStorePath,
  sharedPackageStorePath,
  startWorkOrderBackops,
} from "../../src/work/order-workspace";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

// The host runs git on an order tree only inside the write sandbox, so these need it (macOS), like the executor tests.
const hostTest = test.skipIf(!existsSync(SANDBOX_BINARY));

let dir: string;
let originDir: string;
let workRootBase: string;
let queue: WorkOrderQueue;

function gitIn(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-ws-"));
  originDir = join(dir, "origin.git");
  const seedDir = join(dir, "seed");
  workRootBase = join(dir, "work-root");
  mkdirSync(seedDir, { recursive: true });
  mkdirSync(workRootBase, { recursive: true });

  gitIn(seedDir, ["init", "-b", "master"]);
  writeFileSync(join(seedDir, "README.md"), "# Seed\n", "utf-8");
  gitIn(seedDir, ["add", "README.md"]);
  gitIn(seedDir, ["commit", "-m", "initial"]);
  gitIn(dir, ["clone", "--bare", seedDir, originDir]);

  queue = WorkOrderQueue.open(join(dir, "work.db"));
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("order-workspace & Backops cleanup (#917)", () => {
  test("creates lightweight git worktrees sharing one bare object store and package store", () => {
    const sharedMods = join(dir, "shared-mods");
    mkdirSync(sharedMods, { recursive: true });
    writeFileSync(join(sharedMods, "marker.txt"), "ok\n", "utf-8");

    const o1 = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 11, assignee: "finn" }).order;
    const o2 = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 12, assignee: "cleo" }).order;

    const ws1 = prepareOrderWorkspace({
      workRootBase,
      orderId: o1.orderId,
      repo: "org/anima",
      source: originDir,
      branch: `aura/11-${o1.orderId}`,
      base: "master",
      sharedNodeModulesDir: sharedMods,
    });
    const ws2 = prepareOrderWorkspace({
      workRootBase,
      orderId: o2.orderId,
      repo: "org/anima",
      source: originDir,
      branch: `aura/12-${o2.orderId}`,
      base: "master",
      sharedNodeModulesDir: sharedMods,
    });

    const expectedStore = sharedObjectStorePath(workRootBase, "org/anima");
    expect(ws1.sharedObjectStore).toBe(expectedStore);
    expect(ws2.sharedObjectStore).toBe(expectedStore);
    expect(ws1.sharedPackageStore).toBe(sharedPackageStorePath(workRootBase));
    expect(ws1.env.PNPM_STORE_DIR).toContain("pkg-store");
    expect(ws1.env.BUN_INSTALL_CACHE_DIR).toContain("pkg-store");

    // Neither tree is a full clone: each borrows objects from the shared store.
    const gitPointer1 = readFileSync(join(ws1.tree, ".git"), "utf-8");
    const gitPointer2 = readFileSync(join(ws2.tree, ".git"), "utf-8");
    expect(gitPointer1).toContain("gitdir:");
    // Each order's Git directory is its own, inside the order root (the only place the author may write).
    expect(gitPointer1).toContain(join(ws1.orderId, "git"));
    expect(gitPointer2).toContain(join(ws2.orderId, "git"));
    expect(lstatSync(join(ws1.tree, "node_modules")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(ws2.tree, "node_modules")).isSymbolicLink()).toBe(true);
  });

  hostTest("cleanupFinishedOrderWorktrees removes done/dropped worktrees and preserves open/claimed ones", () => {
    const openOrd = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 1, assignee: "finn" }).order;
    const claimedOrd = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 2, assignee: "finn" }).order;
    const doneOrd = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 3, assignee: "finn" }).order;
    const droppedOrd = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 4, assignee: "finn" }).order;

    queue.claim(claimedOrd.orderId, "finn");
    queue.claim(doneOrd.orderId, "finn");
    queue.complete(doneOrd.orderId, "finn", { prNumber: 55, prHead: "a".repeat(40) });
    queue.drop(droppedOrd.orderId, "closed issue");

    const wsOpen = prepareOrderWorkspace({ workRootBase, orderId: openOrd.orderId, repo: "org/anima", source: originDir, branch: "b1" });
    const wsClaimed = prepareOrderWorkspace({ workRootBase, orderId: claimedOrd.orderId, repo: "org/anima", source: originDir, branch: "b2" });
    const wsDone = prepareOrderWorkspace({ workRootBase, orderId: doneOrd.orderId, repo: "org/anima", source: originDir, branch: "b3" });
    const wsDropped = prepareOrderWorkspace({ workRootBase, orderId: droppedOrd.orderId, repo: "org/anima", source: originDir, branch: "b4" });

    // Dry-run reports candidates without deleting them.
    const dryOut = JSON.parse(runWorkOrdersCommand(
      queue,
      parseWorkOrdersArgs(["orders", "cleanup", "--root", workRootBase, "--json"]),
    )) as { dryRun: boolean; removed: string[]; skipped: string[] };
    expect(dryOut.dryRun).toBe(true);
    expect(dryOut.removed.sort()).toEqual([doneOrd.orderId, droppedOrd.orderId].sort());
    expect(existsSync(wsDone.root)).toBe(true);

    // Actual cleanup deletes done + dropped order directories and prunes shared store worktree metadata.
    const clean = cleanupFinishedOrderWorktrees({ queue, workRootBase });
    expect(clean.errors).toEqual([]);
    expect(clean.removed.sort()).toEqual([doneOrd.orderId, droppedOrd.orderId].sort());
    expect(clean.skipped.sort()).toEqual([openOrd.orderId, claimedOrd.orderId].sort());

    expect(existsSync(wsDone.root)).toBe(false);
    expect(existsSync(wsDropped.root)).toBe(false);
    expect(existsSync(wsOpen.tree)).toBe(true);
    expect(existsSync(wsClaimed.tree)).toBe(true);
  });

  hostTest("preserves existing PR branch commits for resolve-review, rejects mismatched reuse, and guards dirty dropped trees", () => {
    // Push an existing PR branch commit onto originDir without advancing master.
    const prSeed = join(dir, "pr-seed");
    gitIn(dir, ["clone", originDir, prSeed]);
    gitIn(prSeed, ["checkout", "-b", "feat/pr-branch"]);
    writeFileSync(join(prSeed, "PR_FILE.txt"), "pr commit\n", "utf-8");
    gitIn(prSeed, ["add", "PR_FILE.txt"]);
    gitIn(prSeed, ["commit", "-m", "pr commit"]);
    const prSha = gitIn(prSeed, ["rev-parse", "HEAD"]);
    gitIn(prSeed, ["push", "origin", "feat/pr-branch"]);

    const revOrd = queue.enqueue({
      kind: "resolve-review",
      repo: "org/anima",
      prNumber: 77,
      prHead: prSha,
      assignee: "finn",
    }).order;
    const ws = prepareOrderWorkspace({
      workRootBase,
      orderId: revOrd.orderId,
      repo: "org/anima",
      source: originDir,
      branch: "feat/pr-branch",
      resumeBranch: true,
    });
    expect(gitIn(ws.tree, ["rev-parse", "HEAD"])).toBe(prSha);
    expect(existsSync(join(ws.tree, "PR_FILE.txt"))).toBe(true);

    // Reusing the same tree when someone switched its branch must fail closed.
    gitIn(ws.tree, ["checkout", "-b", "wrong-branch"]);
    expect(() =>
      prepareOrderWorkspace({
        workRootBase,
        orderId: revOrd.orderId,
        repo: "org/anima",
        source: originDir,
        branch: "feat/pr-branch",
        resumeBranch: true,
      }),
    ).toThrow(/expected "feat\/pr-branch"/);

    // Restoring branch then marking dropped with uncommitted edits refuses deletion unless force=true.
    gitIn(ws.tree, ["checkout", "feat/pr-branch"]);
    writeFileSync(join(ws.tree, "DIRTY.txt"), "uncommitted progress\n", "utf-8");
    queue.drop(revOrd.orderId, "handoff dirty");

    const blockedClean = cleanupFinishedOrderWorktrees({ queue, workRootBase });
    expect(blockedClean.removed).toEqual([]);
    expect(blockedClean.errors.some((e) => e.includes(revOrd.orderId) && e.includes("uncommitted"))).toBe(true);
    expect(existsSync(ws.tree)).toBe(true);

    const forcedClean = cleanupFinishedOrderWorktrees({ queue, workRootBase, force: true });
    expect(forcedClean.errors).toEqual([]);
    expect(forcedClean.removed).toEqual([revOrd.orderId]);
    expect(existsSync(ws.root)).toBe(false);
  });

  hostTest("saveOrderCommit moves a branch that an older worktree has checked out (#1114)", () => {
    const o = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 90, assignee: "finn" }).order;
    const ws = prepareOrderWorkspace({ workRootBase, orderId: o.orderId, repo: "org/anima", source: originDir, branch: "work/x" });
    gitIn(ws.tree, ["config", "user.name", "T"]);
    gitIn(ws.tree, ["config", "user.email", "t@example.invalid"]);
    writeFileSync(join(ws.tree, "NEW.txt"), "n\n", "utf-8");
    gitIn(ws.tree, ["add", "NEW.txt"]);
    gitIn(ws.tree, ["commit", "-m", "progress"]);
    const sha = gitIn(ws.tree, ["rev-parse", "HEAD"]);
    const store = ws.sharedObjectStore;
    gitIn(store, ["branch", "work/x", "master"]);
    gitIn(store, ["worktree", "add", join(dir, "legacy"), "work/x"]);
    const saved = saveOrderCommit({ sharedObjectStore: store, root: ws.root, home: ws.home, ref: "refs/heads/work/x" });
    expect(saved.err).toBe("");
    expect(saved.ok).toBe(true);
    expect(gitIn(store, ["rev-parse", "refs/heads/work/x"])).toBe(sha);
  });

  hostTest("cleanup detaches a finished tree it cannot delete (#1114)", () => {
    const o = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 91, assignee: "finn" }).order;
    const ws = prepareOrderWorkspace({ workRootBase, orderId: o.orderId, repo: "org/anima", source: originDir, branch: "work/y" });
    queue.claim(o.orderId, "finn");
    queue.complete(o.orderId, "finn", { prNumber: 5, prHead: "a".repeat(40) });
    writeFileSync(join(ws.tree, "README.md"), "edited\n", "utf-8");
    const res = cleanupFinishedOrderWorktrees({ queue, workRootBase });
    expect(res.errors.length).toBe(1);
    expect(existsSync(ws.tree)).toBe(true);
    expect(Bun.spawnSync(["git", "symbolic-ref", "-q", "HEAD"], { cwd: ws.tree }).exitCode).not.toBe(0);
    expect(readFileSync(join(ws.tree, "README.md"), "utf-8")).toBe("edited\n");
  });

  hostTest("cleanup detaches an older-layout tree registered in the shared store (#1114)", () => {
    const o = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 92, assignee: "finn" }).order;
    // A current order creates the shared store; the older order's tree is a worktree of that store.
    prepareOrderWorkspace({ workRootBase, orderId: o.orderId, repo: "org/anima", source: originDir, branch: "work/seed" });
    const store = sharedObjectStorePath(workRootBase, "org/anima");
    const legacy = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 93, assignee: "finn" }).order;
    const legacyTree = join(workRootBase, "orders", legacy.orderId, "tree");
    gitIn(store, ["branch", "work/z", "master"]);
    gitIn(store, ["worktree", "add", legacyTree, "work/z"]);
    queue.claim(legacy.orderId, "finn");
    queue.complete(legacy.orderId, "finn", { prNumber: 6, prHead: "b".repeat(40) });
    writeFileSync(join(legacyTree, "README.md"), "edited\n", "utf-8");
    cleanupFinishedOrderWorktrees({ queue, workRootBase });
    expect(existsSync(legacyTree)).toBe(true);
    expect(gitIn(store, ["worktree", "list", "--porcelain"])).not.toContain("branch refs/heads/work/z");
    expect(readFileSync(join(legacyTree, "README.md"), "utf-8")).toBe("edited\n");
  });

  hostTest("archives unpushed commits to archive/order-<id> before removal and skips archive when already on remote", async () => {
    const unpushedOrd = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 71, assignee: "finn" }).order;
    const pushedOrd = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 72, assignee: "finn" }).order;

    const wsUnpushed = prepareOrderWorkspace({
      workRootBase,
      orderId: unpushedOrd.orderId,
      repo: "org/anima",
      source: originDir,
      branch: `finn/71-${unpushedOrd.orderId}`,
    });
    writeFileSync(join(wsUnpushed.tree, "UNPUSHED.txt"), "local commit\n", "utf-8");
    gitIn(wsUnpushed.tree, ["add", "UNPUSHED.txt"]);
    gitIn(wsUnpushed.tree, ["commit", "-m", "unpushed local commit"]);
    const unpushedSha = gitIn(wsUnpushed.tree, ["rev-parse", "HEAD"]);
    queue.claim(unpushedOrd.orderId, "finn");
    queue.complete(unpushedOrd.orderId, "finn", { prNumber: 710, prHead: unpushedSha });

    const wsPushed = prepareOrderWorkspace({
      workRootBase,
      orderId: pushedOrd.orderId,
      repo: "org/anima",
      source: originDir,
      branch: `finn/72-${pushedOrd.orderId}`,
    });
    writeFileSync(join(wsPushed.tree, "PUSHED.txt"), "remote commit\n", "utf-8");
    gitIn(wsPushed.tree, ["add", "PUSHED.txt"]);
    gitIn(wsPushed.tree, ["commit", "-m", "pushed commit"]);
    gitIn(wsPushed.tree, ["push", "origin", `finn/72-${pushedOrd.orderId}`]);
    const pushedSha = gitIn(wsPushed.tree, ["rev-parse", "HEAD"]);
    // Refresh shared store remotes so origin/<branch> is visible to Backops check.
    prepareOrderWorkspace({
      workRootBase,
      orderId: pushedOrd.orderId,
      repo: "org/anima",
      source: originDir,
      branch: `finn/72-${pushedOrd.orderId}`,
    });
    queue.claim(pushedOrd.orderId, "finn");
    queue.complete(pushedOrd.orderId, "finn", { prNumber: 720, prHead: pushedSha });

    // Dry-run identifies the unpushed workspace without pushing an archive branch yet.
    const dryClean = cleanupFinishedOrderWorktrees({ queue, workRootBase, dryRun: true });
    expect(dryClean.archived).toEqual([`${unpushedOrd.orderId}->archive/order-${unpushedOrd.orderId}`]);
    expect(gitIn(originDir, ["branch", "--list", `archive/order-${unpushedOrd.orderId}`])).toBe("");

    // Real cleanup pushes archive/order-<id> ONLY for unpushedOrd, leaves pushedOrd unarchived, and removes both.
    const clean = cleanupFinishedOrderWorktrees({ queue, workRootBase });
    expect(clean.errors).toEqual([]);
    expect(clean.archived).toEqual([`${unpushedOrd.orderId}->archive/order-${unpushedOrd.orderId}`]);
    expect(clean.removed.sort()).toEqual([unpushedOrd.orderId, pushedOrd.orderId].sort());
    expect(gitIn(originDir, ["rev-parse", `refs/heads/archive/order-${unpushedOrd.orderId}`])).toBe(unpushedSha);
    expect(gitIn(originDir, ["branch", "--list", `archive/order-${pushedOrd.orderId}`])).toBe("");
    expect(existsSync(wsUnpushed.root)).toBe(false);
    expect(existsSync(wsPushed.root)).toBe(false);

    // Periodic backops wrapper runs cleanly and resolves stop() deterministically.
    const stop = startWorkOrderBackops({ queue, workRootBase, intervalMs: 60_000, runOnStart: true });
    await stop();
  });
});

test("a missing local clone is named in the error instead of a bare git failure", () => {
  const base = mkdtempSync(join(tmpdir(), "ows-missing-"));
  try {
    expect(() =>
      ensureSharedObjectStore({ workRootBase: base, repo: "rfcclub/seal", source: join(base, "no-such-clone") }),
    ).toThrow(/no local clone of rfcclub\/seal/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("orderTreeHead answers null when the sandboxed git cannot run at all", () => {
  // The sandboxed git throws instead of reporting a failed exit when it cannot start (no sandbox binary on Linux,
  // no tree on disk). Reading the tree head is a question, not a claim: the answer is null, never an exception.
  const base = mkdtempSync(join(tmpdir(), "ows-head-"));
  try {
    expect(orderTreeHead({ root: join(base, "no-such-order"), home: join(base, "no-such-home") })).toBeNull();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("orderTreeContains answers false when the sandboxed git cannot run at all", () => {
  const base = mkdtempSync(join(tmpdir(), "ows-contains-"));
  try {
    expect(orderTreeContains({ root: join(base, "no-such-order"), home: join(base, "no-such-home") }, "a".repeat(40))).toBe(false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an existing tree that git cannot read fails with the named error, not a spawn throw", () => {
  const base = mkdtempSync(join(tmpdir(), "ows-existing-"));
  try {
    const src = join(base, "src");
    mkdirSync(src);
    Bun.spawnSync(["git", "init", "-q", src]);
    const workRootBase = join(base, "work");
    const root = join(workRootBase, "orders", "ord_x1");
    mkdirSync(join(root, "tree"), { recursive: true });
    let msg = "";
    try {
      prepareOrderWorkspace({ workRootBase, orderId: "ord_x1", repo: "org/anima", source: src, branch: "b1" });
    } catch (e) {
      msg = String(e);
    }
    expect(msg).not.toMatch(/posix_spawn|ENOENT|RangeError/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
