import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_HANDOFF_DEPTH, DROP_REASON_HANDOFF_DEPTH_CAP, REVIEW_RETRY_MAX_ROUND, WorkOrderQueue, orderUniqueKey } from "../../src/work/order-queue";
import { parseWorkOrdersArgs, runWorkOrdersCommand } from "../../src/work/order-cli";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

const HEAD1 = "a".repeat(40);
const HEAD2 = "b".repeat(40);

let dir: string;
let dbPath: string;
let clock: number;
let queue: WorkOrderQueue;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-queue-"));
  dbPath = join(dir, "work.db");
  clock = 1_700_000_000_000;
  queue = WorkOrderQueue.open(dbPath, { now: () => ++clock });
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("WorkOrderQueue (#917)", () => {
  test("WorkStore.migrate() creates work_orders table cleanly in the ANIMA work DB", () => {
    const storePath = join(dir, "store-work.db");
    const store = WorkStore.open(storePath);
    store.close();
    const reopened = WorkOrderQueue.open(storePath);
    const res = reopened.enqueue({ kind: "implement", repo: "org/repo", issue: 42, assignee: "finn" });
    expect(res.created).toBe(true);
    expect(reopened.list({ assignee: "finn" })).toHaveLength(1);
    reopened.close();
  });

  test("orderUniqueKey enforces unique key per (kind, issue/PR, head, round) and prevents duplicates", () => {
    const k1 = orderUniqueKey({ kind: "implement", repo: "Org/Repo", issue: 7 });
    const k2 = orderUniqueKey({ kind: "implement", repo: "org/repo", issue: 7, reviewRound: 0 });
    expect(k1).toBe(k2);

    const first = queue.enqueue({ kind: "implement", repo: "Org/Repo", issue: 7, assignee: "finn", priority: 5 });
    const dup = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 7, assignee: "cleo", priority: 99 });
    expect(first.created).toBe(true);
    expect(dup.created).toBe(false);
    expect(dup.order.orderId).toBe(first.order.orderId);
    expect(dup.order.assignee).toBe("finn");

    const rev1 = queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 12, prHead: HEAD1, reviewRound: 1, assignee: "finn" });
    const rev1Dup = queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 12, prHead: HEAD1.toUpperCase(), reviewRound: 1, assignee: "finn" });
    const rev2 = queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 12, prHead: HEAD1, reviewRound: 2, assignee: "finn" });
    expect(rev1.created).toBe(true);
    expect(rev1Dup.created).toBe(false);
    // One active check order per pull request (#1135), whatever the round.
    expect(rev2.created).toBe(false);
    expect(rev2.order.orderId).toBe(rev1.order.orderId);
    expect(queue.claim(rev1.order.orderId, "finn").ok).toBe(true);
    expect(queue.complete(rev1.order.orderId, "finn").ok).toBe(true);
    const rev2Next = queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 12, prHead: HEAD1, reviewRound: 2, assignee: "finn" });
    expect(rev2Next.created).toBe(true);
  });

  test("pullAndClaim pulls unassigned orders and prefers orders explicitly assigned to the agent", () => {
    const unassignedLow = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 1, priority: 10 }).order;
    const unassignedHigh = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 2, priority: 90 }).order;
    const assigned = queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 5, prHead: HEAD1, assignee: "finn", priority: 20 }).order;
    queue.enqueue({ kind: "implement", repo: "org/repo", issue: 3, assignee: "cleo", priority: 100 });

    // Assigned order for finn wins over unassigned orders first.
    const first = queue.pullAndClaim("finn");
    expect(first?.orderId).toBe(assigned.orderId);
    expect(first?.state).toBe("claimed");

    // Next pull gets highest-priority unassigned order and binds assignee to finn.
    const second = queue.pullAndClaim("finn");
    expect(second?.orderId).toBe(unassignedHigh.orderId);
    expect(second?.state).toBe("claimed");
    expect(second?.assignee).toBe("finn");

    const third = queue.pullAndClaim("finn");
    expect(third?.orderId).toBe(unassignedLow.orderId);
    expect(third?.assignee).toBe("finn");

    // Cleo's assigned order cannot be pulled by finn.
    expect(queue.pullAndClaim("finn")).toBeNull();
  });

  test("partial unique index allows re-enqueueing after drop or done while preventing duplicate active orders", () => {
    const first = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 77 });
    expect(first.created).toBe(true);
    const activeDup = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 77 });
    expect(activeDup.created).toBe(false);

    // After drop -> new open order can be created cleanly.
    queue.drop(first.order.orderId, "dropped in test");
    const recreatedAfterDrop = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 77 });
    expect(recreatedAfterDrop.created).toBe(true);
    expect(recreatedAfterDrop.order.orderId).not.toBe(first.order.orderId);

    // After done -> new open order can be created if PR closed unmerged and issue still needs work.
    queue.claim(recreatedAfterDrop.order.orderId, "finn");
    queue.complete(recreatedAfterDrop.order.orderId, "finn");
    const recreatedAfterDone = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 77 });
    expect(recreatedAfterDone.created).toBe(true);
  });

  test("pullAndClaim queries assignee orders highest-priority first, FIFO on ties, and claims atomically", () => {
    queue.enqueue({ kind: "implement", repo: "org/repo", issue: 1, assignee: "finn", priority: 10 });
    queue.enqueue({ kind: "implement", repo: "org/repo", issue: 2, assignee: "finn", priority: 50 });
    queue.enqueue({ kind: "implement", repo: "org/repo", issue: 3, assignee: "finn", priority: 50 });
    queue.enqueue({ kind: "implement", repo: "org/repo", issue: 4, assignee: "cleo", priority: 100 });

    const first = queue.pullAndClaim("finn");
    expect(first?.issue).toBe(2);
    expect(first?.state).toBe("claimed");

    // Second worker reading the same order sees not-open and gets the next available one.
    const second = queue.pullAndClaim("finn");
    expect(second?.issue).toBe(3);

    const third = queue.pullAndClaim("finn");
    expect(third?.issue).toBe(1);

    expect(queue.pullAndClaim("finn")).toBeNull();
  });

  test("claim refuses orders assigned to another agent and enforces single claimant", () => {
    const assigned = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 9, assignee: "cleo" }).order;
    const unassigned = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 10, assignee: null }).order;

    const stolen = queue.claim(assigned.orderId, "finn");
    expect(stolen.ok).toBe(false);
    if (!stolen.ok) expect(stolen.reason).toBe("assigned-to-other");

    // Racing claimants on an unassigned order: exactly one wins.
    const q2 = WorkOrderQueue.open(dbPath, { now: () => ++clock });
    try {
      const r1 = queue.claim(unassigned.orderId, "finn");
      const r2 = q2.claim(unassigned.orderId, "lena");
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.reason).toBe("not-open");
    } finally {
      q2.close();
    }
  });

  test("complete marks claimed implement/resolve-review orders done with PR metadata", () => {
    const impl = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 15, assignee: "finn" }).order;
    expect(queue.complete(impl.orderId, "finn").ok).toBe(false); // must be claimed first

    queue.claim(impl.orderId, "finn");
    const wrongActor = queue.complete(impl.orderId, "cleo", { prNumber: 88, prHead: HEAD1 });
    expect(wrongActor.ok).toBe(false);
    if (!wrongActor.ok) expect(wrongActor.reason).toBe("wrong-assignee");

    const done = queue.complete(impl.orderId, "finn", { prNumber: 88, prHead: HEAD1 });
    expect(done.ok).toBe(true);
    if (done.ok) {
      expect(done.order.state).toBe("done");
      expect(done.order.prNumber).toBe(88);
      expect(done.order.prHead).toBe(HEAD1);
    }
  });

  test("handoff drops the unfinished order and atomically opens a continuation order carrying the note", () => {
    const ord = queue.enqueue({
      kind: "implement",
      repo: "org/repo",
      issue: 21,
      assignee: "finn",
      priority: 75,
    }).order;
    queue.claim(ord.orderId, "finn");

    const handed = queue.handoff(ord.orderId, "finn", "Parsed config schema; left CLI flags for next attempt.");
    expect(handed.ok).toBe(true);
    if (handed.ok) {
      expect(handed.previous.state).toBe("dropped");
      expect(handed.previous.handoffNote).toBe("Parsed config schema; left CLI flags for next attempt.");
      expect(handed.next.state).toBe("open");
      expect(handed.next.assignee).toBe("finn");
      expect(handed.next.priority).toBe(75);
      expect(handed.next.reviewRound).toBe(1);
      expect(handed.next.handoffNote).toBe("Parsed config schema; left CLI flags for next attempt.");
      expect(handed.next.uniqueKey).not.toBe(handed.previous.uniqueKey);
    }

    // Continuation order can be pulled and handed off again safely.
    const nextClaimed = queue.pullAndClaim("finn");
    expect(nextClaimed?.orderId).toBe(handed.ok ? handed.next.orderId : "");
    const secondHandoff = queue.handoff(nextClaimed!.orderId, "finn", "CLI flags done; run final test matrix.");
    expect(secondHandoff.ok).toBe(true);
    if (secondHandoff.ok) expect(secondHandoff.next.reviewRound).toBe(2);
  });

  test("validates inputs fail-closed", () => {
    expect(() => queue.enqueue({ kind: "implement", repo: "bad-repo", issue: 1 })).toThrow();
    expect(() => queue.enqueue({ kind: "implement", repo: "org/repo" })).toThrow();
    expect(() => queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 5 })).toThrow();
    expect(() => queue.enqueue({ kind: "resolve-review", repo: "org/repo", prNumber: 5, prHead: HEAD2, assignee: "bad id!" })).toThrow();
  });

  test("order-cli parses and executes work orders subcommands", () => {
    queue.enqueue({ kind: "implement", repo: "org/repo", issue: 31, assignee: "finn", priority: 20 });

    const pulledOut = runWorkOrdersCommand(queue, parseWorkOrdersArgs(["orders", "pull", "--agent", "finn", "--json"]));
    const pulled = JSON.parse(pulledOut) as { order: { orderId: string; state: string } };
    expect(pulled.order.state).toBe("claimed");

    const handoffOut = runWorkOrdersCommand(
      queue,
      parseWorkOrdersArgs(["orders", "handoff", pulled.order.orderId, "--agent", "finn", "--note", "Added parser", "--json"]),
    );
    const handed = JSON.parse(handoffOut) as { previous: { state: string }; next: { orderId: string; state: string } };
    expect(handed.previous.state).toBe("dropped");
    expect(handed.next.state).toBe("open");

    runWorkOrdersCommand(queue, parseWorkOrdersArgs(["orders", "claim", handed.next.orderId, "--agent", "finn"]));
    const doneOut = runWorkOrdersCommand(
      queue,
      parseWorkOrdersArgs(["orders", "complete", handed.next.orderId, "--agent", "finn", "--pr", "99", "--head", HEAD1, "--json"]),
    );
    expect((JSON.parse(doneOut) as { order: { state: string } }).order.state).toBe("done");
  });

  test("enforces handoff chain depth cap, tracks parentOrderId, and supports legacy schema upgrades", () => {
    let cur = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 44, assignee: "finn" }).order;
    expect(cur.parentOrderId).toBeNull();
    expect(queue.handoffDepth(cur.orderId)).toBe(0);

    for (let step = 1; step <= DEFAULT_MAX_HANDOFF_DEPTH; step++) {
      const claimed = queue.pullAndClaim("finn");
      expect(claimed?.orderId).toBe(cur.orderId);
      expect(claimed?.claimedAt).not.toBeNull();
      const res = queue.handoff(cur.orderId, "finn", `step ${step}`);
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error("expected ok");
      expect(res.next.parentOrderId).toBe(cur.orderId);
      expect(queue.handoffDepth(res.next.orderId)).toBe(step);
      cur = res.next;
    }

    // Attempt past DEFAULT_MAX_HANDOFF_DEPTH must drop the order and refuse to spawn another child.
    queue.claim(cur.orderId, "finn");
    const capped = queue.handoff(cur.orderId, "finn", "still unfinished");
    expect(capped.ok).toBe(false);
    if (!capped.ok) {
      expect(capped.reason).toBe("depth-cap-reached");
      expect(capped.order?.state).toBe("dropped");
      expect(capped.order?.handoffNote).toContain("depth cap");
      expect(capped.order?.dropReason).toBe(DROP_REASON_HANDOFF_DEPTH_CAP);
    }
    expect(queue.pullAndClaim("finn")).toBeNull();

    // CLI honors --max-depth and exits cleanly with depth-cap JSON output.
    const root2 = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 45, assignee: "finn" }).order;
    queue.claim(root2.orderId, "finn");
    const firstOut = JSON.parse(runWorkOrdersCommand(
      queue,
      parseWorkOrdersArgs(["orders", "handoff", root2.orderId, "--agent", "finn", "--note", "p1", "--max-depth", "1", "--json"]),
    )) as { next: { orderId: string } };
    queue.claim(firstOut.next.orderId, "finn");
    const capOut = JSON.parse(runWorkOrdersCommand(
      queue,
      parseWorkOrdersArgs(["orders", "handoff", firstOut.next.orderId, "--agent", "finn", "--note", "p2", "--max-depth", "1", "--json"]),
    )) as { capReached: boolean; order: { state: string } };
    expect(capOut.capReached).toBe(true);
    expect(capOut.order.state).toBe("dropped");

    // Existing Slice 1/2 work_orders table missing Slice 3 columns upgrades cleanly.
    const legacyDb = new Database(":memory:");
    legacyDb.run(`
      CREATE TABLE work_orders (
        order_id TEXT PRIMARY KEY,
        unique_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        repo TEXT NOT NULL,
        issue INTEGER,
        pr_number INTEGER,
        pr_head TEXT,
        review_round INTEGER NOT NULL DEFAULT 0,
        assignee TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        handoff_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    const upgraded = WorkOrderQueue.fromDatabase(legacyDb);
    const created = upgraded.enqueue({ kind: "implement", repo: "org/repo", issue: 46, assignee: "finn" }).order;
    expect(created.claimReclaims).toBe(0);
    expect(created.parentOrderId).toBeNull();
    legacyDb.close();
  });

  test("releaseStaleClaim requeues once on first timeout and drops on second timeout", () => {
    const ord = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 50, assignee: "finn" }).order;
    const claimed = queue.pullAndClaim("finn")!;
    expect(claimed.claimedAt).not.toBeNull();

    const first = queue.releaseStaleClaim(ord.orderId, "session limit expired");
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.action).toBe("requeued");
      expect(first.order.state).toBe("open");
      expect(first.order.assignee).toBe("finn");
      expect(first.order.claimedAt).toBeNull();
      expect(first.order.claimReclaims).toBe(1);
    }

    const reclaimed = queue.pullAndClaim("finn")!;
    expect(reclaimed.orderId).toBe(ord.orderId);
    const second = queue.releaseStaleClaim(ord.orderId, "session limit expired again");
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.action).toBe("dropped");
      expect(second.order.state).toBe("dropped");
      expect(second.order.handoffNote).toContain("dropped:");
    }
  });

  test("stats and hasLiveLegacyWork report queue health and dual-lane legacy ownership", () => {
    const store = WorkStore.open(dbPath);
    const workCfg = loadWorkConfig({ author: "finn" });
    try {
      store.createWork({
        repo: "org/repo",
        issue: 80,
        approvedDigest: "111111111111",
        config: workCfg,
      });
      expect(queue.hasLiveLegacyWork("org/repo", 80)).toBe(true);
      expect(queue.hasLiveLegacyWork("org/repo", 81)).toBe(false);

      const accepted = store.createWork({
        repo: "org/repo",
        issue: 82,
        approvedDigest: "222222222222",
        config: workCfg,
      });
      store.setState(accepted.work.workId, "accepted");
      expect(queue.hasLiveLegacyWork("org/repo", 82)).toBe(false);
    } finally {
      store.close();
    }

    const o1 = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 90, assignee: "finn" }).order;
    const o2 = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 91, assignee: "finn" }).order;
    queue.claim(o1.orderId, "finn");
    const h1 = queue.handoff(o1.orderId, "finn", "step 1");
    if (!h1.ok) throw new Error("expected h1");
    queue.claim(o2.orderId, "finn");
    queue.releaseStaleClaim(o2.orderId, "timeout");

    // Also add a completed 2-hop handoff chain; active depth must count open/claimed chains only (depth = 1).
    const o3 = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 92, assignee: "finn" }).order;
    queue.claim(o3.orderId, "finn");
    const c1 = queue.handoff(o3.orderId, "finn", "c1");
    if (!c1.ok) throw new Error("expected c1");
    queue.claim(c1.next.orderId, "finn");
    const c2 = queue.handoff(c1.next.orderId, "finn", "c2");
    if (!c2.ok) throw new Error("expected c2");
    queue.claim(c2.next.orderId, "finn");
    queue.complete(c2.next.orderId, "finn", { prNumber: 92, prHead: HEAD1 });

    const stats = queue.stats();
    expect(stats.total).toBe(6);
    expect(stats.counts.open).toBe(2);
    expect(stats.counts.done).toBe(1);
    expect(stats.counts.dropped).toBe(3);
    expect(stats.reclaimsTotal).toBe(1);
    expect(stats.maxHandoffDepth).toBe(1);
    expect(stats.oldestActiveAt).not.toBeNull();

    const cliStats = JSON.parse(
      runWorkOrdersCommand(queue, parseWorkOrdersArgs(["orders", "stats", "--json"])),
    ) as { total: number; counts: { open: number }; maxHandoffDepth: number };
    expect(cliStats.total).toBe(6);
    expect(cliStats.counts.open).toBe(2);
    expect(cliStats.maxHandoffDepth).toBe(1);
  });
});

describe("claims left by an earlier lane process", () => {
  const claimedBy = (agent: string, issue: number, source?: string) => {
    queue.enqueue({ kind: "implement", repo: "org/repo", issue, assignee: agent });
    return queue.pullAndClaim(agent, "work", source)!;
  };

  test("goes back to open with the same assignee and no reclaim counted", () => {
    const left = claimedBy("finn", 70, "lane:earlier");
    clock += 120_000;

    expect(queue.releaseOrphanedLaneClaims("lane:now", 90_000)).toBe(1);
    const after = queue.get(left.orderId)!;
    expect([after.state, after.assignee, after.claimedAt, after.claimReclaims]).toEqual(["open", "finn", null, 0]);
  });

  test("leaves this process's claims, hand claims and claims still being renewed", () => {
    const own = claimedBy("a", 71, "lane:now");
    const hand = claimedBy("b", 72);
    const stale = claimedBy("c", 73, "lane:other");
    clock += 120_000;
    queue.renewClaim(stale.orderId, "c");

    expect(queue.releaseOrphanedLaneClaims("lane:now", 90_000)).toBe(0);
    for (const order of [own, hand, stale]) expect(queue.get(order.orderId)!.state).toBe("claimed");
  });

  test("an order taken by hand after a lane held it is a hand claim", () => {
    const left = claimedBy("finn", 74, "lane:earlier");
    queue.releaseStaleClaim(left.orderId);
    expect(queue.claim(left.orderId, "finn").ok).toBe(true);
    clock += 120_000;

    expect(queue.releaseOrphanedLaneClaims("lane:now", 90_000)).toBe(0);
  });
});

describe("review retry exhaustion", () => {
  test("marks a reviewer exhausted on a head only after a retry drop at the retry cap", () => {
    const target = { repo: "org/repo", prNumber: 90, prHead: HEAD1 };
    expect([...queue.reviewRetriesExhaustedByAgent(target)]).toEqual([]);

    const low = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 90, prHead: HEAD1, reviewRound: 0, assignee: "miriam" }).order;
    queue.drop(low.orderId, "dropped: retry after rate limit");
    expect([...queue.reviewRetriesExhaustedByAgent(target)]).toEqual([]);

    const capped = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 90, prHead: HEAD1, reviewRound: REVIEW_RETRY_MAX_ROUND, assignee: "samus" }).order;
    queue.drop(capped.orderId, "dropped: retry after gateway timeout");
    expect([...queue.reviewRetriesExhaustedByAgent(target)]).toEqual(["samus"]);

    const otherDrop = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 90, prHead: HEAD1, reviewRound: REVIEW_RETRY_MAX_ROUND, assignee: "carin" }).order;
    queue.drop(otherDrop.orderId, "dropped: pull request head changed");
    expect([...queue.reviewRetriesExhaustedByAgent(target)]).toEqual(["samus"]);

    // Other heads and other pull requests do not inherit the exhaustion.
    expect([...queue.reviewRetriesExhaustedByAgent({ ...target, prHead: HEAD2 })]).toEqual([]);
    expect([...queue.reviewRetriesExhaustedByAgent({ ...target, prNumber: 91 })]).toEqual([]);
  });
});

describe("structured drop_reason for handoff depth cap (#1106)", () => {
  test("counts resolve-review rounds by drop_reason rather than handoff_note wording", () => {
    const db = new Database(":memory:");
    const q = WorkOrderQueue.fromDatabase(db, { now: () => ++clock });
    const target = { repo: "org/repo", prNumber: 1106, prHead: HEAD1 };

    // Depth-capped resolve-review order sets dropReason; ordinary handoff child starts with null.
    const root = q.enqueue({
      kind: "resolve-review",
      repo: "org/repo",
      prNumber: 1106,
      prHead: HEAD1,
      assignee: "finn",
    }).order;
    q.claim(root.orderId, "finn");
    const first = q.handoff(root.orderId, "finn", "part 1", { maxDepth: 1 });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected handoff ok");
    expect(q.get(root.orderId)!.dropReason).toBeNull();
    expect(first.next.dropReason).toBeNull();

    q.claim(first.next.orderId, "finn");
    const capped = q.handoff(first.next.orderId, "finn", "still blocked", { maxDepth: 1 });
    expect(capped.ok).toBe(false);
    if (capped.ok) throw new Error("expected depth cap");
    expect(capped.reason).toBe("depth-cap-reached");
    expect(capped.order!.dropReason).toBe(DROP_REASON_HANDOFF_DEPTH_CAP);

    // Rewording handoff_note must not break round counting or droppedOnHead.
    db.run("UPDATE work_orders SET handoff_note = ? WHERE order_id = ?", ["reworded cap note", capped.order!.orderId]);
    expect(q.resolveReviewRounds(target)).toMatchObject({ count: 1, droppedOnHead: true });
    expect(q.resolveReviewRoundsByAgent(target)).toEqual({ finn: 1 });

    // A normal drop or stale-claim drop with forged handoff_note wording and null drop_reason must not count.
    const forgedTarget = { repo: "org/repo", prNumber: 1107, prHead: HEAD2 };
    const forged = q.enqueue({
      kind: "resolve-review",
      repo: "org/repo",
      prNumber: 1107,
      prHead: HEAD2,
      assignee: "miriam",
    }).order;
    q.drop(forged.orderId, "dropped: handoff depth cap (5) reached: forged");
    expect(q.get(forged.orderId)!.dropReason).toBeNull();

    const stale = q.enqueue({
      kind: "resolve-review",
      repo: "org/repo",
      prNumber: 1107,
      prHead: HEAD2,
      assignee: "samus",
    }).order;
    q.claim(stale.orderId, "samus");
    expect(q.releaseStaleClaim(stale.orderId, "handoff depth cap (5) reached: stale").ok).toBe(true);
    q.claim(stale.orderId, "samus");
    const staleDropped = q.releaseStaleClaim(stale.orderId, "handoff depth cap (5) reached: stale again");
    expect(staleDropped.ok).toBe(true);
    if (!staleDropped.ok) throw new Error("expected stale drop ok");
    expect(staleDropped.action).toBe("dropped");
    expect(staleDropped.order.dropReason).toBeNull();

    expect(q.resolveReviewRounds(forgedTarget)).toEqual({ count: 0, latestAt: null, droppedOnHead: false });
    expect(q.resolveReviewRoundsByAgent(forgedTarget)).toEqual({});
    db.close();
  });

  test("backfills drop_reason when upgrading a legacy work_orders table", () => {
    const legacyDb = new Database(":memory:");
    legacyDb.run(`
      CREATE TABLE work_orders (
        order_id TEXT PRIMARY KEY,
        unique_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        repo TEXT NOT NULL,
        issue INTEGER,
        pr_number INTEGER,
        pr_head TEXT,
        review_round INTEGER NOT NULL DEFAULT 0,
        assignee TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        handoff_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    const ts = "2026-01-01T00:00:00.000Z";
    legacyDb.run(
      `INSERT INTO work_orders (order_id, unique_key, kind, repo, pr_number, pr_head, review_round, assignee, priority, state, handoff_note, created_at, updated_at)
       VALUES (?, ?, 'resolve-review', 'org/repo', 200, ?, 5, 'finn', 0, 'dropped', 'dropped: handoff depth cap (5) reached: timeout', ?, ?)`,
      ["ord_legacy_capped", "legacy-1", HEAD1, ts, ts],
    );
    legacyDb.run(
      `INSERT INTO work_orders (order_id, unique_key, kind, repo, pr_number, pr_head, review_round, assignee, priority, state, handoff_note, created_at, updated_at)
       VALUES (?, ?, 'resolve-review', 'org/repo', 200, ?, 1, 'miriam', 0, 'dropped', 'dropped: PR closed', ?, ?)`,
      ["ord_legacy_other", "legacy-2", HEAD1, ts, ts],
    );
    legacyDb.run(
      `INSERT INTO work_orders (order_id, unique_key, kind, repo, pr_number, pr_head, review_round, assignee, priority, state, handoff_note, created_at, updated_at)
       VALUES (?, ?, 'resolve-review', 'org/repo', 200, ?, 2, 'samus', 0, 'open', 'dropped: handoff depth cap (5) reached: ignored', ?, ?)`,
      ["ord_legacy_open", "legacy-3", HEAD1, ts, ts],
    );

    const upgraded = WorkOrderQueue.fromDatabase(legacyDb);
    expect(upgraded.get("ord_legacy_capped")!.dropReason).toBe(DROP_REASON_HANDOFF_DEPTH_CAP);
    expect(upgraded.get("ord_legacy_other")!.dropReason).toBeNull();
    expect(upgraded.get("ord_legacy_open")!.dropReason).toBeNull();
    expect(upgraded.resolveReviewRounds({ repo: "org/repo", prNumber: 200, prHead: HEAD1 })).toEqual({
      count: 1,
      latestAt: ts,
      droppedOnHead: true,
    });
    expect(upgraded.resolveReviewRoundsByAgent({ repo: "org/repo", prNumber: 200 })).toEqual({ finn: 1 });

    // Re-opening after clearing drop_reason must not re-backfill once the column already exists.
    legacyDb.run("UPDATE work_orders SET drop_reason = NULL WHERE order_id = 'ord_legacy_capped'");
    const reopened = WorkOrderQueue.fromDatabase(legacyDb);
    expect(reopened.get("ord_legacy_capped")!.dropReason).toBeNull();
    legacyDb.close();
  });
});

describe("JSON excluded_agents storage (#1098)", () => {
  test("rejects commas at the write/claim boundary while storing valid excluded agents as JSON", () => {
    expect(() =>
      queue.enqueue({ kind: "implement", repo: "org/repo", issue: 1098, excludedAgents: ["a,b"] }),
    ).toThrow(RangeError);
    expect(() => queue.pullAndClaim("a,b")).toThrow(RangeError);

    const db = new Database(":memory:");
    const q = WorkOrderQueue.fromDatabase(db, { now: () => ++clock });
    const ord = q.enqueue({ kind: "implement", repo: "org/repo", issue: 1098, excludedAgents: ["Finn", "miriam"] }).order;
    expect(() => q.setExcludedAgents(ord.orderId, ["a,b"])).toThrow(RangeError);

    const stored = db.query("SELECT excluded_agents FROM work_orders WHERE order_id = ?").get(ord.orderId) as { excluded_agents: string | null };
    expect(stored.excluded_agents).toBe('["finn","miriam"]');
    expect(q.get(ord.orderId)!.excludedAgents).toEqual(["finn", "miriam"]);

    const cleared = q.setExcludedAgents(ord.orderId, []);
    expect(cleared?.excludedAgents).toEqual([]);
    const clearedRow = db.query("SELECT excluded_agents FROM work_orders WHERE order_id = ?").get(ord.orderId) as { excluded_agents: string | null };
    expect(clearedRow.excluded_agents).toBeNull();
    db.close();
  });

  test("round-trips comma-bearing JSON entries across get/handoff and avoids false exclusion in pullAndClaim", () => {
    const db = new Database(":memory:");
    const q = WorkOrderQueue.fromDatabase(db, { now: () => ++clock });

    const o1 = q.enqueue({ kind: "implement", repo: "org/repo", issue: 1099 }).order;
    const o2 = q.enqueue({ kind: "implement", repo: "org/repo", issue: 1100 }).order;
    db.run("UPDATE work_orders SET excluded_agents = ? WHERE order_id IN (?, ?)", ['[" a,b "," c "]', o1.orderId, o2.orderId]);

    expect(q.get(o1.orderId)!.excludedAgents).toEqual(["a,b", "c"]);

    // Trimmed JSON match blocks padded " c " in both pullAndClaim and claim, even with different casing.
    expect(q.pullAndClaim("C")).toBeNull();
    const blockedClaim = q.claim(o1.orderId, "c");
    expect(blockedClaim.ok).toBe(false);
    if (!blockedClaim.ok) expect(blockedClaim.reason).toBe("excluded-author");

    // Substrings of "a,b" are not falsely excluded.
    const claimedA = q.pullAndClaim("a");
    expect(claimedA?.orderId).toBe(o1.orderId);
    const claimedB = q.pullAndClaim("b");
    expect(claimedB?.orderId).toBe(o2.orderId);

    // handoff carries existing.excludedAgents through serializeExcludedAgents without splitting commas.
    const handed = q.handoff(o1.orderId, "a", "preserving excluded_agents");
    expect(handed.ok).toBe(true);
    if (!handed.ok) throw new Error("expected handoff ok");
    expect(handed.next.excludedAgents).toEqual(["a,b", "c"]);
    const childRow = db.query("SELECT excluded_agents FROM work_orders WHERE order_id = ?").get(handed.next.orderId) as { excluded_agents: string | null };
    expect(childRow.excluded_agents).toBe('["a,b","c"]');
    db.close();
  });

  test("handles legacy comma-delimited rows and malformed JSON strings without SQLite JSON errors", () => {
    const db = new Database(":memory:");
    const q = WorkOrderQueue.fromDatabase(db, { now: () => ++clock });

    const legacy = q.enqueue({ kind: "implement", repo: "org/repo", issue: 1101 }).order;
    db.run("UPDATE work_orders SET excluded_agents = ? WHERE order_id = ?", [",finn,miriam,", legacy.orderId]);
    expect(q.get(legacy.orderId)!.excludedAgents).toEqual(["finn", "miriam"]);
    expect(q.pullAndClaim("finn")).toBeNull();
    const legacyClaim = q.claim(legacy.orderId, "miriam");
    expect(legacyClaim.ok).toBe(false);
    if (!legacyClaim.ok) expect(legacyClaim.reason).toBe("excluded-author");
    expect(q.pullAndClaim("samus")?.orderId).toBe(legacy.orderId);

    const malformed = q.enqueue({ kind: "implement", repo: "org/repo", issue: 1102 }).order;
    db.run("UPDATE work_orders SET excluded_agents = ? WHERE order_id = ?", ["[not-json", malformed.orderId]);
    expect(q.get(malformed.orderId)!.excludedAgents).toEqual([]);
    expect(q.pullAndClaim("finn")?.orderId).toBe(malformed.orderId);
    db.close();
  });
});
