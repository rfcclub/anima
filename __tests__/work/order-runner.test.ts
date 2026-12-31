import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { RATE_LIMIT_REQUEUE_MAX, buildOrderHandoffNote, rateLimitRetriesFromNote, resolveOrderBranch, runNextWorkOrder } from "../../src/work/order-runner";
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
  dir = mkdtempSync(join(tmpdir(), "anima-order-runner-"));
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

describe("order-runner (#917)", () => {
  test("returns empty when no pullable orders exist", async () => {
    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      runSession: async () => ({ status: "done" }),
    });
    expect(res).toEqual({ status: "empty" });
  });

  hostTest("executes an implement order, verifies PR completion, marks done, and cleans worktree", async () => {
    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 11, assignee: "finn" }).order;
    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      runSession: async ({ workspace }) => {
        writeFileSync(join(workspace.tree, "FEATURE.txt"), "done\n", "utf-8");
        gitIn(workspace.tree, ["add", "FEATURE.txt"]);
        gitIn(workspace.tree, ["commit", "-m", "feat: add feature"]);
        gitIn(workspace.tree, ["push", "origin", workspace.branch]);
        const head = gitIn(workspace.tree, ["rev-parse", "HEAD"]);
        return { status: "done", prNumber: 901, prHead: head };
      },
      verifyDone: async ({ outcome }) => ({ ok: true, prNumber: outcome.prNumber, prHead: outcome.prHead }),
    });

    expect(res.status).toBe("completed");
    if (res.status === "completed") {
      expect(res.order.orderId).toBe(ord.orderId);
      expect(res.order.state).toBe("done");
      expect(res.order.doneAt).not.toBeNull();
      expect(res.order.prNumber).toBe(901);
      expect(res.cleanup?.removed).toEqual([ord.orderId]);
      expect(existsSync(join(workRootBase, "orders", ord.orderId))).toBe(false);
    }
  });

  hostTest("turns limit stop into child handoff order with bounded host note, archives commits, and respects depth cap", async () => {
    const first = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 22, assignee: "finn" }).order;
    let firstBranch = "";

    const attempt1 = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      maxHandoffDepth: 1,
      runSession: async ({ workspace }) => {
        firstBranch = workspace.branch;
        writeFileSync(join(workspace.tree, "PART1.txt"), "step 1\n", "utf-8");
        gitIn(workspace.tree, ["add", "PART1.txt"]);
        return { status: "limit", agentNote: "Implemented part 1; remaining: wire part 2", reason: "max_reached" };
      },
      checkpointCommit: async ({ workspace }) => {
        gitIn(workspace.tree, ["commit", "-m", "wip: part 1"]);
        return { committed: true, sha: gitIn(workspace.tree, ["rev-parse", "HEAD"]), changedFiles: ["PART1.txt"] };
      },
    });

    expect(attempt1.status).toBe("handed-off");
    if (attempt1.status !== "handed-off") throw new Error("expected handed-off");
    expect(attempt1.previous.state).toBe("dropped");
    expect(attempt1.next.parentOrderId).toBe(first.orderId);
    expect(attempt1.next.handoffNote).toContain("[host] stop=max_reached");
    expect(attempt1.next.handoffNote).toContain("files=[PART1.txt]");
    expect(attempt1.cleanup?.archived).toEqual([`${first.orderId}->archive/order-${first.orderId}`]);
    expect(existsSync(join(workRootBase, "orders", first.orderId))).toBe(false);

    // Continuation run OMITS resolveContext completely, yet still resolves root order's branch
    // and checks out the checkpoint commit before hitting depth cap.
    let seenHandoff: string | null = null;
    let childBranch = "";
    let childHadPart1 = false;
    const attempt2 = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      maxHandoffDepth: 1,
      runSession: async ({ order, workspace }) => {
        seenHandoff = order.handoffNote;
        childBranch = workspace.branch;
        childHadPart1 = existsSync(join(workspace.tree, "PART1.txt"));
        return { status: "limit", agentNote: "Still hit deadline", reason: "deadline" };
      },
    });
    expect(seenHandoff).toContain("Implemented part 1");
    expect(childBranch).toBe(firstBranch);
    expect(childHadPart1).toBe(true);
    expect(attempt2.status).toBe("dropped");
    if (attempt2.status === "dropped") {
      expect(attempt2.capReached).toBe(true);
      expect(attempt2.order.state).toBe("dropped");
    }
    expect(queue.pullAndClaim("finn")).toBeNull();
  });

  hostTest("resolveOrderBranch keeps multi-hop handoff chains on the root branch and claim heartbeat refreshes claimedAt", async () => {
    const r0 = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 55, assignee: "finn" }).order;
    queue.claim(r0.orderId, "finn");
    const h1 = queue.handoff(r0.orderId, "finn", "step 1");
    if (!h1.ok) throw new Error("expected h1");
    queue.claim(h1.next.orderId, "finn");
    const h2 = queue.handoff(h1.next.orderId, "finn", "step 2");
    if (!h2.ok) throw new Error("expected h2");

    expect(resolveOrderBranch(h2.next, undefined, queue)).toBe(`finn/55-${r0.orderId}`);

    let tick = 1_700_000_000_000;
    const hbQueue = WorkOrderQueue.open(join(dir, "hb-work.db"), { now: () => (tick += 100) });
    try {
      const ord = hbQueue.enqueue({ kind: "implement", repo: "org/anima", issue: 56, assignee: "finn" }).order;
      let initialClaimedAt: string | null = null;
      const done = await runNextWorkOrder({
        agent: "finn",
        queue: hbQueue,
        workRootBase,
        resolveRepoSource: () => originDir,
        claimHeartbeatMs: 10,
        runSession: async ({ order }) => {
          initialClaimedAt = hbQueue.get(order.orderId)?.claimedAt ?? null;
          await new Promise((r) => setTimeout(r, 35));
          return { status: "done", prNumber: 905, prHead: "d".repeat(40) };
        },
      });
      expect(done.status).toBe("completed");
      const finished = hbQueue.get(ord.orderId)!;
      expect(initialClaimedAt).not.toBeNull();
      expect(finished.claimedAt).not.toBe(initialClaimedAt);
    } finally {
      hbQueue.close();
    }
  });

  hostTest("resumes existing PR branch for resolve-review and keeps unverified done outcomes in handoff", async () => {
    const seedClone = join(dir, "pr-seed");
    gitIn(dir, ["clone", originDir, seedClone]);
    gitIn(seedClone, ["checkout", "-b", "finn/pr-77"]);
    writeFileSync(join(seedClone, "CODE.ts"), "export const v = 1;\n", "utf-8");
    gitIn(seedClone, ["add", "CODE.ts"]);
    gitIn(seedClone, ["commit", "-m", "initial pr"]);
    gitIn(seedClone, ["push", "origin", "finn/pr-77"]);
    const prHead = gitIn(seedClone, ["rev-parse", "HEAD"]);

    queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 77, prHead, assignee: "finn" });

    // Done with failing verification must fall back to handoff instead of marking done falsely.
    const unverified = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      resolveContext: () => ({ branch: "finn/pr-77" }),
      runSession: async () => ({ status: "done" }),
      verifyDone: async () => ({ ok: false, reason: "no new head pushed" }),
    });
    expect(unverified.status).toBe("handed-off");
    // The retry of the same failure waits (#1450); let the wait pass.
    queue.close();
    queue = WorkOrderQueue.open(join(dir, "work.db"), { now: () => Date.now() + 3_600_000 });

    // Second attempt actually edits CODE.ts and pushes new head -> completes cleanly.
    const completed = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      resolveContext: () => ({ branch: "finn/pr-77" }),
      runSession: async ({ workspace }) => {
        expect(readFileSync(join(workspace.tree, "CODE.ts"), "utf-8")).toContain("v = 1");
        writeFileSync(join(workspace.tree, "CODE.ts"), "export const v = 2;\n", "utf-8");
        gitIn(workspace.tree, ["add", "CODE.ts"]);
        gitIn(workspace.tree, ["commit", "-m", "fix: bump v = 2"]);
        gitIn(workspace.tree, ["push", "origin", "finn/pr-77"]);
        return { status: "done", prNumber: 77, prHead: gitIn(workspace.tree, ["rev-parse", "HEAD"]) };
      },
      verifyDone: async ({ outcome }) => ({ ok: true, prNumber: outcome.prNumber, prHead: outcome.prHead }),
    });
    expect(completed.status).toBe("completed");
  });

  test("buildOrderHandoffNote bounds oversized notes safely within HANDOFF_MAX_CHARS", () => {
    const big = "x".repeat(500);
    const note = buildOrderHandoffNote({
      reason: "deadline",
      headSha: "c".repeat(40),
      changedFiles: ["a.ts", "b.ts"],
      agentNote: big,
      maxChars: 160,
    });
    expect(note.length).toBeLessThanOrEqual(160);
    expect(note).toContain("[host] stop=deadline");
    expect(note.endsWith("...")).toBe(true);
  });

  hostTest("hard session error drops order cleanly and leaves no stale workspace behind", async () => {
    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 33, assignee: "finn" }).order;
    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      runSession: async () => {
        throw new Error("provider returned 503");
      },
    });
    expect(res.status).toBe("dropped");
    if (res.status === "dropped") {
      expect(res.order.orderId).toBe(ord.orderId);
      expect(res.order.state).toBe("dropped");
      expect(res.reason).toContain("503");
      expect(existsSync(join(workRootBase, "orders", ord.orderId))).toBe(false);
    }
  });
});

describe("a review order starts only on the current pull request head", () => {
  const reviewOrder = () => {
    const seed = join(dir, "seed");
    gitIn(seed, ["checkout", "-q", "-b", "finn/pr-80"]);
    writeFileSync(join(seed, "CODE.ts"), "one\n", "utf-8");
    gitIn(seed, ["add", "CODE.ts"]);
    gitIn(seed, ["commit", "-qm", "one"]);
    gitIn(seed, ["push", "-q", originDir, "finn/pr-80"]);
    const head = gitIn(seed, ["rev-parse", "HEAD"]);
    queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 80, prHead: head, assignee: "finn" });
    return head;
  };
  const run = (head: string, sessions: string[]) => runNextWorkOrder({
    agent: "finn",
    queue,
    workRootBase,
    resolveRepoSource: () => originDir,
    resolveContext: () => ({ branch: "finn/pr-80", head }),
    runSession: async () => { sessions.push("ran"); return { status: "error", reason: "stop here" }; },
  });

  hostTest("the session does not run when the tree does not contain the head, and no round is spent", async () => {
    reviewOrder();
    const sessions: string[] = [];

    // GitHub already has a newer head than the one this host could fetch.
    const res = await run("f".repeat(40), sessions);

    expect(sessions).toEqual([]);
    expect(res.status).toBe("dropped");
    if (res.status === "dropped") expect(res.reason).toContain("pull request head");
    expect(queue.resolveReviewRounds({ repo: "org/anima", prNumber: 80 }).count).toBe(0);
  });

  hostTest("the session runs when the tree contains the head", async () => {
    const head = reviewOrder();
    const sessions: string[] = [];

    await run(head, sessions);

    expect(sessions).toEqual(["ran"]);
  });
});

describe("review retry settlement", () => {
  hostTest("a transient retry does not enqueue a duplicate when dropping the claimed order fails", async () => {
    queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 81, prHead: "a".repeat(40), assignee: "finn" });
    const res = await runNextWorkOrder({
      agent: "finn",
      lane: "review",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      runSession: async ({ order }) => {
        queue.drop(order.orderId, "dropped: concurrent settlement");
        return { status: "retry", reason: "HTTP 502", retryAfterMs: 1_000 };
      },
    });
    expect(res.status).toBe("dropped");
    expect(queue.list({ kind: "review", state: ["open", "claimed"] }).filter((o) => o.prNumber === 81)).toHaveLength(0);
  });

  hostTest("does not enqueue a retry round for a reviewer already exhausted on the head", async () => {
    const head = "a".repeat(40);
    const spent = queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 82, prHead: head, reviewRound: 4, assignee: "finn" }).order;
    queue.drop(spent.orderId, "dropped: retry after HTTP 502");
    queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 82, prHead: head, reviewRound: 1, assignee: "finn" });
    const res = await runNextWorkOrder({
      agent: "finn",
      lane: "review",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      runSession: async () => ({ status: "retry", reason: "HTTP 502", retryAfterMs: 1_000 }),
    });
    expect(res.status).toBe("dropped");
    expect(queue.list({ kind: "review", state: ["open", "claimed"] }).filter((o) => o.prNumber === 82)).toHaveLength(0);
  });
});

describe("a claim another process took over", () => {
  hostTest("the claim is renewed while the order's context is still being resolved", async () => {
    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 70, assignee: "finn" }).order;
    let before = "";
    let during = "";
    await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      claimSource: "lane:one",
      claimHeartbeatMs: 5,
      resolveRepoSource: () => originDir,
      resolveContext: async () => {
        before = queue.get(ord.orderId)!.claimedAt!;
        await new Promise((r) => setTimeout(r, 60));
        during = queue.get(ord.orderId)!.claimedAt!;
        return {};
      },
      runSession: async () => ({ status: "error", reason: "stop here" }),
    });

    expect(during > before).toBe(true);
  });

  for (const status of ["done", "limit", "error"] as const) {
    hostTest(`a session that ends ${status} after its claim was taken over settles nothing and keeps the workspace`, async () => {
      const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 71, assignee: "finn" }).order;
      const res = await runNextWorkOrder({
        agent: "finn",
        queue,
        workRootBase,
        claimSource: "lane:old",
        resolveRepoSource: () => originDir,
        runSession: async () => {
          await new Promise((r) => setTimeout(r, 30));
          queue.releaseOrphanedLaneClaims("lane:new", 10);
          queue.pullAndClaim("finn", "work", "lane:new");
          return status === "done" ? { status, prNumber: 5, prHead: "a".repeat(40) } : { status, reason: "late" };
        },
      });

      expect(res.status).toBe("superseded");
      expect(queue.get(ord.orderId)!.state).toBe("claimed");
      expect(queue.list().length).toBe(1);
      expect(existsSync(join(workRootBase, "orders", ord.orderId))).toBe(true);
    });
  }
});

describe("rate-limited work orders (#1487)", () => {
  const run = (retryAfterMs = 1_000) => runNextWorkOrder({
    agent: "finn",
    queue,
    workRootBase,
    resolveRepoSource: () => originDir,
    runSession: async () => ({ status: "retry", reason: "rate limited by the model endpoint", retryAfterMs }),
  });

  hostTest("an implement order is requeued with a delay, not dropped", async () => {
    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 91, assignee: "finn" }).order;
    const res = await run();
    expect(res.status).toBe("handed-off");
    const next = queue.list({ state: ["open"] }).find((o) => o.issue === 91)!;
    expect(next.orderId).not.toBe(ord.orderId);
    expect(Date.parse(next.notBefore!)).toBeGreaterThan(Date.now() + 20_000);
    expect(rateLimitRetriesFromNote(next.handoffNote)).toBe(1);
  });

  hostTest("the requeue is bounded: past the cap the order is dropped", async () => {
    queue.enqueue({ kind: "implement", repo: "org/anima", issue: 92, assignee: "finn", handoffNote: `[host] rate-limit-retries=${RATE_LIMIT_REQUEUE_MAX}\nx` });
    const res = await run();
    expect(res.status).toBe("dropped");
    expect(queue.list({ state: ["open"] }).filter((o) => o.issue === 92)).toHaveLength(0);
  });
});
