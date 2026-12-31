import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countHeadApprovals, createOrderDoneVerifier } from "../../src/work/order-production";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { runNextWorkOrder } from "../../src/work/order-runner";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

// PR check loop (#1135, owner 2026-12-20): every check leaves the next check order at the queue tail until the pull
// request merges; a clean check passes without a push; an approval on the head merges; a HANDOFF continues past
// DEFAULT_MAX_HANDOFF_DEPTH.

const hostTest = test.skipIf(!existsSync(SANDBOX_BINARY));
const HEAD = "a".repeat(40);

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

function prBranch(name: string): string {
  const seedClone = join(dir, `seed-${name}`);
  gitIn(dir, ["clone", originDir, seedClone]);
  gitIn(seedClone, ["checkout", "-b", name]);
  writeFileSync(join(seedClone, "CODE.ts"), "export const v = 1;\n", "utf-8");
  gitIn(seedClone, ["add", "CODE.ts"]);
  gitIn(seedClone, ["commit", "-m", "initial pr"]);
  gitIn(seedClone, ["push", "origin", name]);
  return gitIn(seedClone, ["rev-parse", "HEAD"]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-check-loop-"));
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

describe("PR check loop (#1135)", () => {
  hostTest("a clean check completes and queues the next check order at the tail", async () => {
    const head = prBranch("finn/pr-77");
    const order = queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 77, prHead: head, reviewRound: 1, assignee: "finn" }).order;

    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      resolveContext: () => ({ branch: "finn/pr-77" }),
      runSession: async () => ({ status: "done" }),
      verifyDone: async () => ({ ok: true, prNumber: 77, prHead: head }),
    });

    expect(res.status).toBe("completed");
    const open = queue.list({ kind: "resolve-review", state: "open" });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ repo: "org/anima", prNumber: 77, prHead: head, reviewRound: 2, assignee: "finn" });
    expect(open[0]!.orderId).not.toBe(order.orderId);
  });

  hostTest("a merged check ends the loop and queues no next check", async () => {
    const head = prBranch("finn/pr-78");
    queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 78, prHead: head, assignee: "finn" });

    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      resolveContext: () => ({ branch: "finn/pr-78" }),
      runSession: async () => ({ status: "done" }),
      verifyDone: async () => ({ ok: true, prNumber: 78, prHead: head, merged: true }),
    });

    expect(res.status).toBe("completed");
    expect(queue.list({ kind: "resolve-review", state: ["open", "claimed"] })).toEqual([]);
  });

  hostTest("a HANDOFF on a resolve-review order continues past the handoff depth cap", async () => {
    const head = prBranch("finn/pr-88");
    let current = queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 88, prHead: head, assignee: "finn" }).order;
    for (let i = 0; i < 6; i++) {
      queue.claim(current.orderId, "finn");
      const handed = queue.handoff(current.orderId, "finn", `step ${i + 1}`, { maxDepth: Infinity });
      if (!handed.ok) throw new Error(`handoff ${i + 1} failed: ${handed.reason}`);
      current = handed.next;
    }
    expect(queue.handoffDepth(current.orderId)).toBe(6);

    let sawHandoff: string | null = null;
    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      resolveContext: () => ({ branch: "finn/pr-88" }),
      // A low cap would stop an implement chain here; the check loop ignores it for resolve-review.
      maxHandoffDepth: 1,
      runSession: async ({ order }) => {
        sawHandoff = order.handoffNote;
        return { status: "limit", reason: "deadline", agentNote: "still working on review" };
      },
    });

    expect(sawHandoff ?? "").toContain("step 6");
    expect(res.status).toBe("handed-off");
    if (res.status === "handed-off") {
      expect(res.next.reviewRound).toBeGreaterThan(current.reviewRound);
      expect(res.next.handoffNote).toContain("still working on review");
    }
  });
});

describe("check-loop invariants (#1135)", () => {
  test("a second resolve-review enqueue for a pull request with an active check order returns the existing one", () => {
    const first = queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 5, prHead: HEAD, reviewRound: 1, assignee: "finn" });
    expect(first.created).toBe(true);
    const second = queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 5, prHead: HEAD, reviewRound: 2, assignee: "finn" });
    expect(second.created).toBe(false);
    expect(second.order.orderId).toBe(first.order.orderId);
    expect(queue.list({ kind: "resolve-review", state: ["open", "claimed"] })).toHaveLength(1);
  });
});

describe("check-loop backoff (#1135)", () => {
  hostTest("a no-op check queues the next check order with a notBefore backoff", async () => {
    const head = prBranch("finn/pr-79");
    queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 79, prHead: head, assignee: "finn" });
    const before = Date.now();
    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      resolveContext: () => ({ branch: "finn/pr-79" }),
      runSession: async () => ({ status: "done" }),
      verifyDone: async () => ({ ok: true, prNumber: 79, prHead: head, noop: true }),
    });
    expect(res.status).toBe("completed");
    const next = queue.list({ kind: "resolve-review", state: "open" })[0]!;
    expect(next.notBefore).not.toBeNull();
    const due = Date.parse(next.notBefore!);
    expect(due).toBeGreaterThanOrEqual(before + 5 * 60_000 - 1_000);
    expect(due).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 1_000);
  });

  test("an order with a future notBefore is not pullable until it is due", () => {
    let clock = Date.parse("2026-03-01T12:00:00.000Z");
    const q = WorkOrderQueue.open(join(dir, "backoff.db"), { now: () => clock });
    try {
      const order = q.enqueue({
        kind: "resolve-review", repo: "org/anima", prNumber: 90, prHead: HEAD, reviewRound: 1, assignee: "finn",
        notBefore: new Date(clock + 60_000).toISOString(),
      }).order;
      expect(order.notBefore).not.toBeNull();
      expect(q.pullAndClaim("finn")).toBeNull();
      clock += 61_000;
      expect(q.pullAndClaim("finn")?.orderId).toBe(order.orderId);
    } finally {
      q.close();
    }
  });
});

describe("resolve-review verification under the check loop (#1135)", () => {
  const feedback = (over: Record<string, unknown> = {}) => ({
    headSha: HEAD,
    state: "open" as const,
    merged: false,
    authorLogin: "finn-bot",
    changeRequests: 0,
    unresolvedComments: 0,
    reviewRound: 0,
    ...over,
  });
  const order = (over: Record<string, unknown> = {}) => ({
    kind: "resolve-review", repo: "org/anima", prNumber: 5, prHead: HEAD, assignee: "finn", excludedAgents: [], ...over,
  });
  const ws = { branch: "b" } as never;

  test("a clean head with an approval merges and reports merged: true", async () => {
    const calls: Array<{ repo: string; number: number; head: string }> = [];
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => feedback(),
      readPrReviews: async () => [{ commitId: HEAD, authorLogin: "cleo-bot", state: "APPROVED" }],
      authorActorByAgent: { finn: "finn-bot" },
      checksGreen: async () => true,
      mergePullRequest: async (repo, number, head) => {
        calls.push({ repo, number, head });
        return { merged: true };
      },
    });
    const res = await verify({ order: order() as never, workspace: ws, outcome: { status: "done" } });
    expect(res).toEqual({ ok: true, prNumber: 5, prHead: HEAD, merged: true });
    expect(calls).toEqual([{ repo: "org/anima", number: 5, head: HEAD }]);
  });

  test("an approval with pending or unreadable checks does not merge (check re-queues with backoff)", async () => {
    let merged = 0;
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => feedback(),
      readPrReviews: async () => [{ commitId: HEAD, authorLogin: "cleo-bot", state: "APPROVED" }],
      authorActorByAgent: { finn: "finn-bot" },
      checksGreen: async () => false,
      mergePullRequest: async () => { merged += 1; return { merged: true }; },
    });
    const res = await verify({ order: order() as never, workspace: ws, outcome: { status: "done" } });
    expect(res).toEqual({ ok: true, prNumber: 5, prHead: HEAD, noop: true });
    expect(merged).toBe(0);
  });

  test("a held pull request ends the loop without merging or re-queueing", async () => {
    let merged = 0;
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => feedback(),
      readPrReviews: async () => [{ commitId: HEAD, authorLogin: "cleo-bot", state: "APPROVED" }],
      authorActorByAgent: { finn: "finn-bot" },
      checksGreen: async () => true,
      isPullRequestHeld: async () => true,
      mergePullRequest: async () => { merged += 1; return { merged: true }; },
    });
    const res = await verify({ order: order() as never, workspace: ws, outcome: { status: "done" } });
    expect(res).toEqual({ ok: true, prNumber: 5, prHead: HEAD, terminal: true });
    expect(merged).toBe(0);
  });

  test("a closed pull request ends the loop as terminal, not as merged", async () => {
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => ({ ...feedback(), state: "closed" as never, merged: false }),
      authorActorByAgent: { finn: "finn-bot" },
    });
    const res = await verify({ order: order() as never, workspace: ws, outcome: { status: "done" } });
    expect(res).toEqual({ ok: true, prNumber: 5, prHead: HEAD, terminal: true });
  });

  test("a clean head without an approval passes the check without merging", async () => {
    let merged = 0;
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => feedback(),
      readPrReviews: async () => [{ commitId: HEAD, authorLogin: "cleo-bot", state: "COMMENTED" }],
      authorActorByAgent: { finn: "finn-bot" },
      mergePullRequest: async () => { merged += 1; return { merged: true }; },
    });
    const res = await verify({ order: order() as never, workspace: ws, outcome: { status: "done" } });
    expect(res).toEqual({ ok: true, prNumber: 5, prHead: HEAD, noop: true });
    expect(merged).toBe(0);
  });

  test("a standing change request never merges, though another reviewer approved the moved head", async () => {
    let merged = 0;
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => feedback({ headSha: "b".repeat(40), changeRequests: 1 }),
      readPrReviews: async () => [{ commitId: "b".repeat(40), authorLogin: "cleo-bot", state: "APPROVED" }],
      authorActorByAgent: { finn: "finn-bot" },
      checksGreen: async () => true,
      mergePullRequest: async () => { merged += 1; return { merged: true }; },
    });
    const res = await verify({ order: order() as never, workspace: ws, outcome: { status: "done" } });
    expect(res.ok).toBe(true);
    expect(merged).toBe(0);
  });

  test("a later dismissed review clears an earlier approval on the same head", () => {
    const reviews = [
      { commitId: HEAD, authorLogin: "cleo-bot", state: "APPROVED" },
      { commitId: HEAD, authorLogin: "cleo-bot", state: "DISMISSED" },
    ];
    expect(countHeadApprovals(reviews, HEAD, "finn-bot")).toBe(0);
  });

  test("a comment after an approval keeps the approval; the author never counts", () => {
    const reviews = [
      { commitId: HEAD, authorLogin: "cleo-bot", state: "APPROVED" },
      { commitId: HEAD, authorLogin: "cleo-bot", state: "COMMENTED" },
      { commitId: HEAD, authorLogin: "finn-bot", state: "APPROVED" },
    ];
    expect(countHeadApprovals(reviews, HEAD, "finn-bot")).toBe(1);
  });

  test("a standing change request alone passes as a no-op on the same head and never merges (#1138)", async () => {
    let merged = 0;
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => feedback({ changeRequests: 1 }),
      readPrReviews: async () => [{ commitId: HEAD, authorLogin: "cleo-bot", state: "APPROVED" }],
      authorActorByAgent: { finn: "finn-bot" },
      checksGreen: async () => true,
      mergePullRequest: async () => { merged += 1; return { merged: true }; },
    });
    const res = await verify({ order: order() as never, workspace: ws, outcome: { status: "done" } });
    expect(res).toEqual({ ok: true, prNumber: 5, prHead: HEAD, noop: true });
    expect(merged).toBe(0);
  });

  test("a change request with an unresolved thread still fails on an unchanged head (#1138)", async () => {
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => feedback({ changeRequests: 1, unresolvedComments: 1 }),
      readPrReviews: async () => [{ commitId: HEAD, authorLogin: "cleo-bot", state: "APPROVED" }],
      authorActorByAgent: { finn: "finn-bot" },
      mergePullRequest: async () => ({ merged: true }),
    });
    const res = await verify({ order: order() as never, workspace: ws, outcome: { status: "done" } });
    expect(res).toEqual({ ok: false, reason: expect.stringContaining("head unchanged") });
  });
});

describe("a check with nothing to resolve runs no model session (#1495)", () => {
  hostTest("a no-op pre-check completes the order without runSession and queues the next check", async () => {
    const head = prBranch("finn/pr-80");
    queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 80, prHead: head, assignee: "finn" });
    let sessions = 0;
    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      resolveContext: () => ({ branch: "finn/pr-80" }),
      runSession: async () => { sessions += 1; return { status: "done" }; },
      verifyDone: async () => ({ ok: true, prNumber: 80, prHead: head, noop: true }),
    });
    expect(res.status).toBe("completed");
    expect(sessions).toBe(0);
    expect(queue.list({ kind: "resolve-review", state: "open" })[0]!.notBefore).not.toBeNull();
  });

  hostTest("a check that needs work still runs the session", async () => {
    const head = prBranch("finn/pr-81");
    queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 81, prHead: head, assignee: "finn" });
    let sessions = 0;
    await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      resolveContext: () => ({ branch: "finn/pr-81" }),
      runSession: async () => { sessions += 1; return { status: "done" }; },
      verifyDone: async () => ({ ok: false, reason: "still has unresolved review thread(s)" }),
    });
    expect(sessions).toBe(1);
  });
});
