import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOrderQueue, kindsOfLane, laneOfKind } from "../../src/work/order-queue";
import { parseWorkOrdersArgs, runWorkOrdersCommand } from "../../src/work/order-cli";
import { runNextWorkOrder } from "../../src/work/order-runner";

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
});
