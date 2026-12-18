import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOrderQueue, kindsOfLane, laneOfKind } from "../../src/work/order-queue";
import { parseWorkOrdersArgs, runWorkOrdersCommand } from "../../src/work/order-cli";
import { runNextWorkOrder } from "../../src/work/order-runner";
import { startWorkOrderWorkerTick } from "../../src/work/order-production";

const HEAD1 = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const HEAD3 = "c".repeat(40);

let dir: string;
let queue: WorkOrderQueue;
let clock: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-lanes-"));
  clock = 1_700_000_000_000;
  queue = WorkOrderQueue.open(join(dir, "work.db"), { now: () => ++clock });
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

function reviewOrder(priority = 0, prNumber = 70) {
  return queue.enqueue({ kind: "review", repo: "org/repo", prNumber, prHead: HEAD3, priority }).order;
}

describe("two-lane order queue, slice 1 (#935)", () => {
  test("[LN-1] every kind belongs to exactly one lane", () => {
    expect(laneOfKind("implement")).toBe("work");
    expect(laneOfKind("resolve-review")).toBe("work");
    expect(laneOfKind("review")).toBe("review");
    expect(kindsOfLane("work")).toContain("implement");
    expect(kindsOfLane("work")).toContain("resolve-review");
    expect(kindsOfLane("work")).not.toContain("review");
    expect(kindsOfLane("review")).toEqual(["review"]);
    const all = [...kindsOfLane("work"), ...kindsOfLane("review")];
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(3);
  });

  test("[LN-2] an unknown lane is refused and changes nothing", () => {
    const impl = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 1 }).order;
    expect(() => queue.pullAndClaim("finn", "all" as never)).toThrow(RangeError);
    expect(() => queue.claim(impl.orderId, "finn", "all" as never)).toThrow(RangeError);
    expect(() => queue.list({ lane: "all" as never })).toThrow(RangeError);
    expect(queue.get(impl.orderId)?.state).toBe("open");
  });

  test("[LN-3] a work pull, with or without a lane, never returns a review order", () => {
    const review = reviewOrder(100);
    const impl = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 2, priority: 1 }).order;
    const fixer = queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 5, prHead: HEAD1, priority: 0 }).order;

    const first = queue.pullAndClaim("finn");
    expect(first?.orderId).toBe(impl.orderId);
    const second = queue.pullAndClaim("finn", "work");
    expect(second?.orderId).toBe(fixer.orderId);
    expect(queue.pullAndClaim("finn", "work")).toBeNull();
    expect(queue.pullAndClaim("finn")).toBeNull();

    const untouched = queue.get(review.orderId)!;
    expect(untouched.state).toBe("open");
    expect(untouched.assignee).toBeNull();
  });

  test("[LN-4] a review pull never returns a work order", () => {
    const impl = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 3, priority: 50 }).order;
    const fixer = queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 6, prHead: HEAD1, assignee: "ria" }).order;
    expect(queue.pullAndClaim("ria", "review")).toBeNull();
    expect(queue.get(impl.orderId)?.state).toBe("open");
    expect(queue.get(fixer.orderId)?.state).toBe("open");

    const review = reviewOrder(0);
    const claimed = queue.pullAndClaim("ria", "review");
    expect(claimed?.orderId).toBe(review.orderId);
    expect(claimed?.state).toBe("claimed");
    expect(claimed?.assignee).toBe("ria");
  });

  test("[LN-5] assignment and priority order hold inside the lane", () => {
    const unassigned = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 4, priority: 90 }).order;
    const mine = queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 7, prHead: HEAD1, assignee: "finn", priority: 1 }).order;
    const theirs = queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 8, prHead: HEAD2, assignee: "ria", priority: 99 }).order;

    expect(queue.pullAndClaim("finn", "work")?.orderId).toBe(mine.orderId);
    expect(queue.pullAndClaim("finn", "work")?.orderId).toBe(unassigned.orderId);
    expect(queue.pullAndClaim("finn", "work")).toBeNull();
    expect(queue.get(theirs.orderId)?.state).toBe("open");
  });

  test("[LN-6] a claim by id fenced to the wrong lane is refused", () => {
    const review = reviewOrder();
    const impl = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 5 }).order;

    const wrongWork = queue.claim(review.orderId, "finn", "work");
    expect(wrongWork).toEqual({ ok: false, reason: "wrong-lane", order: expect.objectContaining({ orderId: review.orderId }) });
    const wrongReview = queue.claim(impl.orderId, "ria", "review");
    expect(wrongReview.ok).toBe(false);
    if (!wrongReview.ok) expect(wrongReview.reason).toBe("wrong-lane");
    expect(queue.get(review.orderId)?.state).toBe("open");
    expect(queue.get(impl.orderId)?.state).toBe("open");

    expect(queue.claim(review.orderId, "ria", "review").ok).toBe(true);
    expect(queue.claim(impl.orderId, "finn").ok).toBe(true);
  });

  test("[LN-7] list and stats are reported per lane", () => {
    queue.enqueue({ kind: "implement", repo: "org/repo", issue: 6 });
    queue.enqueue({ kind: "implement", repo: "org/repo", issue: 7 });
    queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 9, prHead: HEAD1 });
    reviewOrder(0, 71);
    reviewOrder(0, 72);
    const done = queue.pullAndClaim("finn", "work")!;
    queue.complete(done.orderId, "finn", {});
    const reviewDone = queue.pullAndClaim("ria", "review")!;
    queue.complete(reviewDone.orderId, "ria", {});

    const reviews = queue.list({ lane: "review" });
    expect(reviews.length).toBe(2);
    expect(reviews.every((o) => o.kind === "review")).toBe(true);
    expect(queue.list({ lane: "work", state: "open" }).every((o) => o.kind !== "review")).toBe(true);

    const s = queue.stats();
    expect(s.lanes.work.counts.open).toBe(2);
    expect(s.lanes.work.counts.done).toBe(1);
    expect(s.lanes.review.counts.open).toBe(1);
    expect(s.lanes.review.counts.done).toBe(1);
    expect(s.total).toBe(s.lanes.work.total + s.lanes.review.total);
    expect(s.counts.open).toBe(3);
  });

  test("[LN-8] the runner and the CLI honor the lane", async () => {
    const review = reviewOrder(100);
    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase: join(dir, "work-root"),
      resolveRepoSource: () => join(dir, "missing.git"),
      runSession: async () => ({ status: "done" }),
    });
    expect(res).toEqual({ status: "empty" });
    expect(queue.get(review.orderId)?.state).toBe("open");

    const listCmd = parseWorkOrdersArgs(["orders", "list", "--lane", "review", "--json"]);
    const listed = JSON.parse(await runWorkOrdersCommand(queue, listCmd));
    expect(listed.orders.every((o: { kind: string }) => o.kind === "review")).toBe(true);

    const pullCmd = parseWorkOrdersArgs(["orders", "pull", "--agent", "ria", "--lane", "review", "--json"]);
    const pulled = JSON.parse(await runWorkOrdersCommand(queue, pullCmd));
    expect(pulled.order.orderId).toBe(review.orderId);

    const statsText = await runWorkOrdersCommand(queue, parseWorkOrdersArgs(["orders", "stats"]));
    expect(statsText).toContain("work:");
    expect(statsText).toContain("review:");

    expect(() => parseWorkOrdersArgs(["orders", "pull", "--agent", "ria", "--lane", "bogus"])).toThrow(/lane/);
  });

  test("[LN-9] pre-assigned review orders for distinct reviewers on one head do not collide", () => {
    const first = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 80, prHead: HEAD1, assignee: "carin", priority: 200 });
    const second = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 80, prHead: HEAD1, assignee: "samus", priority: 200 });
    const dup = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 80, prHead: HEAD1, assignee: "carin", priority: 200 });
    expect(first.created).toBe(true);
    expect(second.created).toBe(true);
    expect(first.order.orderId).not.toBe(second.order.orderId);
    expect(dup.created).toBe(false);
    expect(dup.order.orderId).toBe(first.order.orderId);
  });

  test("[LN-10] excludedAgents prevents an author from pulling or claiming a review order on their own PR", () => {
    const ord = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 81,
      prHead: HEAD1,
      excludedAgents: ["finn"],
    }).order;
    expect(ord.excludedAgents).toEqual(["finn"]);
    expect(queue.pullAndClaim("finn", "review")).toBeNull();
    const denied = queue.claim(ord.orderId, "finn", "review");
    expect(denied).toEqual({ ok: false, reason: "excluded-author", order: expect.objectContaining({ orderId: ord.orderId }) });
    expect(queue.get(ord.orderId)?.state).toBe("open");

    expect(() =>
      queue.enqueue({
        kind: "review",
        repo: "org/repo",
        prNumber: 82,
        prHead: HEAD1,
        assignee: "finn",
        excludedAgents: ["finn"],
      }),
    ).toThrow(RangeError);

    const claimed = queue.pullAndClaim("ria", "review");
    expect(claimed?.orderId).toBe(ord.orderId);
  });

  test("[LN-11] stats expose per-kind counts and oldestOpenAt so idle and starved lanes are distinct", async () => {
    const idleStats = queue.stats();
    expect(idleStats.lanes.review.oldestOpenAt).toBeNull();
    expect(idleStats.kinds.implement.total).toBe(0);
    expect(idleStats.kinds["resolve-review"].total).toBe(0);
    expect(idleStats.kinds.review.total).toBe(0);

    queue.enqueue({ kind: "implement", repo: "org/repo", issue: 91 });
    queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 92, prHead: HEAD1 });
    const rev = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 93, prHead: HEAD2 }).order;

    const starved = queue.stats();
    expect(starved.kinds.implement.counts.open).toBe(1);
    expect(starved.kinds["resolve-review"].counts.open).toBe(1);
    expect(starved.kinds.review.counts.open).toBe(1);
    expect(starved.lanes.review.oldestOpenAt).toBe(rev.createdAt);

    queue.pullAndClaim("ria", "review");
    const claimedOnly = queue.stats();
    expect(claimedOnly.lanes.review.counts.open).toBe(0);
    expect(claimedOnly.lanes.review.counts.claimed).toBe(1);
    expect(claimedOnly.lanes.review.oldestActiveAt).toBe(rev.createdAt);
    expect(claimedOnly.lanes.review.oldestOpenAt).toBeNull();

    const text = await runWorkOrdersCommand(queue, parseWorkOrdersArgs(["orders", "stats"]));
    expect(text).toContain("implement:");
    expect(text).toContain("resolve-review:");
    expect(text).toContain("review:");
  });

  test("[LN-12] a free work-lane worker claims an unassigned implement order on one tick despite another agent's resolve-review backlog", async () => {
    queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 11, prHead: HEAD1, assignee: "finn", priority: 200 });
    queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 12, prHead: HEAD2, assignee: "finn", priority: 200 });
    const impl = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 95, priority: 0 }).order;

    const started: Array<{ agent: string; orderId: string }> = [];
    const repoDir = join(dir, "repo");
    const init = (args: string[]) => Bun.spawnSync({ cmd: ["git", ...args], stdout: "pipe", stderr: "pipe" });
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(repoDir, { recursive: true });
    init(["-C", repoDir, "init", "-q", "-b", "master"]);
    writeFileSync(join(repoDir, "README.md"), "hi\n");
    init(["-C", repoDir, "add", "-A"]);
    init(["-C", repoDir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);

    const stop = startWorkOrderWorkerTick({
      queue,
      agents: ["finn", "cleo"],
      lane: "work",
      concurrency: 2,
      intervalMs: 60_000,
      runOnStart: true,
      workRootBase: join(dir, "work-root"),
      resolveRepoSource: () => repoDir,
      verifyDone: async () => ({ ok: true }),
      runSession: async ({ order, agent }: any) => {
        started.push({ agent: order.assignee ?? agent, orderId: order.orderId });
        if (order.orderId === impl.orderId) return { status: "done" };
        await Bun.sleep(20);
        return { status: "done" };
      },
    });
    for (let i = 0; i < 40 && queue.get(impl.orderId)?.state !== "done"; i++) {
      await Bun.sleep(15);
    }
    await stop();
    expect(queue.get(impl.orderId)?.state).toBe("done");
    expect(started.some((s) => s.agent === "cleo" && s.orderId === impl.orderId)).toBe(true);
  });

  test("[LN-13] review-lane worker tick consumes review orders without touching work orders or checkpoint committing", async () => {
    const impl = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 96, priority: 100 }).order;
    const rev = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 97, prHead: HEAD1, priority: 0 }).order;
    const rev2 = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 98, prHead: HEAD2, priority: 0 }).order;

    const repoDir = join(dir, "rev-repo");
    const init = (args: string[]) => Bun.spawnSync({ cmd: ["git", ...args], stdout: "pipe", stderr: "pipe" });
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(repoDir, { recursive: true });
    init(["-C", repoDir, "init", "-q", "-b", "master"]);
    writeFileSync(join(repoDir, "README.md"), "hi\n");
    init(["-C", repoDir, "add", "-A"]);
    init(["-C", repoDir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);

    let checkpoints = 0;
    const stop = startWorkOrderWorkerTick({
      queue,
      agents: ["carin"],
      lane: "review",
      intervalMs: 60_000,
      runOnStart: true,
      workRootBase: join(dir, "work-root-rev"),
      resolveRepoSource: () => repoDir,
      checkpointCommit: async () => {
        checkpoints += 1;
        return { committed: true };
      },
      runSession: async ({ order }) => {
        expect(order.kind).toBe("review");
        return order.orderId === rev.orderId ? { status: "limit", reason: "max_reached" } : { status: "done" };
      },
    });
    for (let i = 0; i < 60 && queue.get(rev2.orderId)?.state !== "done"; i++) {
      await Bun.sleep(15);
    }
    await stop();
    expect(checkpoints).toBe(0);
    expect(queue.get(impl.orderId)?.state).toBe("open");
    // A review order hitting limit drops cleanly rather than creating un-checkpointed handoff retries.
    expect(queue.get(rev.orderId)?.state).toBe("dropped");
    expect(queue.list({ kind: "review", state: "open" })).toHaveLength(0);
    expect(queue.get(rev2.orderId)?.state).toBe("done");
  });
});
