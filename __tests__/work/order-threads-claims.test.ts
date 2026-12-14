import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrderDoneVerifier } from "../../src/work/order-production";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { scanWorkOrders, type ApprovedIssueCandidate, type OrderScannerGitHub } from "../../src/work/order-scanner";
import { createPublisher } from "../../src/work/publish";

const HEAD = "a".repeat(40);
const work = (prNumber: number | null) => ({ author: "finn", repo: "org/anima", branch: "b", root: "/nowhere", issue: 1, prNumber }) as never;

describe("an order session can answer its own pull request's review threads", () => {
  const calls: Array<Record<string, unknown>> = [];
  const handle = async (args: Record<string, unknown>) => { calls.push(args); return "{\"status\":\"ok\"}"; };
  beforeEach(() => { calls.length = 0; });

  test("list, reply and resolve go to the order's pull request, whatever the model names", async () => {
    const publish = createPublisher({ base: "master", handle, reviewThreads: true });
    await publish(work(7), { action: "review_threads", pr: 99, repo: "org/other" });
    await publish(work(7), { action: "review_reply", pr: 99, comment: 5, body: "fixed" });
    await publish(work(7), { action: "review_resolve", pr: 99, thread: "T1" });
    expect(calls).toEqual([
      { action: "review_threads", repo: "org/anima", pr: 7 },
      { action: "review_reply", repo: "org/anima", pr: 7, comment: 5, body: "fixed" },
      { action: "review_resolve", repo: "org/anima", pr: 7, thread: "T1" },
    ]);
  });

  test("an order without a pull request, and a publisher without the option, cannot", async () => {
    const on = createPublisher({ base: "master", handle, reviewThreads: true });
    expect(await on(work(null), { action: "review_resolve", thread: "T1" })).toStartWith("Error:");
    const off = createPublisher({ base: "master", handle });
    expect(await off(work(7), { action: "review_resolve", thread: "T1" })).toStartWith("Error:");
    expect(calls).toEqual([]);
  });
});

test("a resolve-review order is not done while a review thread is unresolved", async () => {
  const verify = createOrderDoneVerifier({
    listOpenPrs: async () => [],
    readPrFeedback: async () => ({ headSha: HEAD, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 2, reviewRound: 1 }),
  });
  const res = await verify({
    order: { kind: "resolve-review", repo: "org/anima", prNumber: 5, prHead: "b".repeat(40), assignee: "finn" } as never,
    workspace: { branch: "b" } as never,
    outcome: { status: "done" },
  });
  expect(res).toEqual({ ok: false, reason: expect.stringContaining("2 unresolved review thread") });
});

describe("an issue another agent holds", () => {
  let dir: string;
  let queue: WorkOrderQueue;
  let issues: ApprovedIssueCandidate[];
  const github: OrderScannerGitHub = {
    listApprovedIssues: async () => issues,
    listOpenPrs: async () => [],
    readPrFeedback: async () => { throw new Error("no pull requests"); },
  };
  const scan = () => scanWorkOrders({ queue, github, repos: ["org/anima"], knownAgents: new Set(["finn"]) });
  const issue = (labels: string[]): ApprovedIssueCandidate => ({ repo: "org/anima", number: 3, title: "t", labels, hasOpenPr: false });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-order-claim-"));
    queue = WorkOrderQueue.open(join(dir, "work.db"));
  });
  afterEach(() => { queue.close(); rmSync(dir, { recursive: true, force: true }); });

  test("gets no order", async () => {
    issues = [issue(["claimed:aura"])];
    expect((await scan()).created).toEqual([]);
    expect(queue.list({ state: ["open"] })).toEqual([]);
  });

  test("loses its open order, but an order already being worked is left alone", async () => {
    issues = [issue([])];
    await scan();
    issues = [issue(["assigned:aura"])];
    expect((await scan()).dropped.map((o) => o.issue)).toEqual([3]);

    issues = [issue([])];
    await scan();
    expect(queue.pullAndClaim("finn")?.issue).toBe(3);
    issues = [issue(["claimed:aura"])];
    expect((await scan()).dropped).toEqual([]);
  });
});
