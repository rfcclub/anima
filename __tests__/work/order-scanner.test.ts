import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOrderQueue } from "../../src/work/order-queue";
import {
  scanWorkOrders,
  type ApprovedIssueCandidate,
  type OpenPrCandidate,
  type OrderScannerGitHub,
  type PrFeedbackSummary,
} from "../../src/work/order-scanner";

const HEAD1 = "a".repeat(40);
const HEAD2 = "b".repeat(40);

class FakeScannerGitHub implements OrderScannerGitHub {
  issues = new Map<string, ApprovedIssueCandidate[]>();
  prs = new Map<string, OpenPrCandidate[]>();
  feedback = new Map<string, PrFeedbackSummary>();
  failIssuesRepo: string | null = null;
  failPrsRepo: string | null = null;

  async listApprovedIssues(repo: string): Promise<ApprovedIssueCandidate[]> {
    if (this.failIssuesRepo === repo) throw new Error("GitHub API unavailable");
    return this.issues.get(repo) ?? [];
  }

  async listOpenPrs(repo: string): Promise<OpenPrCandidate[]> {
    if (this.failPrsRepo === repo) throw new Error("GitHub API unavailable");
    return this.prs.get(repo) ?? [];
  }

  async readPrFeedback(repo: string, number: number): Promise<PrFeedbackSummary> {
    const entry = this.feedback.get(`${repo}#${number}`);
    if (!entry) throw new Error(`missing feedback for ${repo}#${number}`);
    return entry;
  }
}

let dir: string;
let queue: WorkOrderQueue;
let gh: FakeScannerGitHub;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-scanner-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"));
  gh = new FakeScannerGitHub();
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("scanWorkOrders (#917)", () => {
  test("creates implement and resolve-review orders deterministically without duplicating on repeat scans", async () => {
    gh.issues.set("org/anima", [
      { repo: "org/anima", number: 101, labels: ["orca:approved", "assigned:finn", "orca:high-priority"] },
      { repo: "org/anima", number: 102, labels: ["orca:approved"], hasOpenPr: true },
    ]);
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 201, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false },
      { repo: "org/anima", number: 202, headSha: HEAD2, authorLogin: "cleo-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#201", {
      headSha: HEAD1,
      state: "open",
      merged: false,
      authorLogin: "finn-bot",
      changeRequests: 1,
      unresolvedComments: 2,
      reviewRound: 1,
    });
    gh.feedback.set("org/anima#202", {
      headSha: HEAD2,
      state: "open",
      merged: false,
      authorLogin: "cleo-bot",
      changeRequests: 0,
      unresolvedComments: 0,
      reviewRound: 0,
    });

    const first = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn", "cleo"]),
      actorToAgent: { "finn-bot": "finn", "cleo-bot": "cleo" },
    });
    expect(first.errors).toEqual([]);
    expect(first.created).toHaveLength(2);

    const impl = first.created.find((o) => o.kind === "implement")!;
    expect(impl.issue).toBe(101);
    expect(impl.assignee).toBe("finn");
    expect(impl.priority).toBe(100);

    const resolve = first.created.find((o) => o.kind === "resolve-review")!;
    expect(resolve.prNumber).toBe(201);
    expect(resolve.prHead).toBe(HEAD1);
    expect(resolve.reviewRound).toBe(1);
    expect(resolve.assignee).toBe("finn");

    // Repeating the scan does not duplicate open/claimed or already-created orders.
    const second = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn", "cleo"]),
      actorToAgent: { "finn-bot": "finn", "cleo-bot": "cleo" },
    });
    expect(second.created).toHaveLength(0);
    expect(second.skippedDuplicates).toBeGreaterThanOrEqual(2);
  });

  test("creates a new resolve-review order for a newer review round after the first round finishes", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 205, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#205", {
      headSha: HEAD1,
      state: "open",
      merged: false,
      authorLogin: "finn-bot",
      changeRequests: 1,
      unresolvedComments: 0,
      reviewRound: 1,
    });

    const round1 = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" },
    });
    expect(round1.created).toHaveLength(1);
    const claimed = queue.pullAndClaim("finn")!;
    queue.complete(claimed.orderId, "finn");

    // Reviewer leaves another comment round on HEAD2 -> creates round 2 order.
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 205, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#205", {
      headSha: HEAD2,
      state: "open",
      merged: false,
      authorLogin: "finn-bot",
      changeRequests: 0,
      unresolvedComments: 1,
      reviewRound: 2,
    });

    const round2 = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" },
    });
    expect(round2.created).toHaveLength(1);
    expect(round2.created[0]!.prHead).toBe(HEAD2);
    expect(round2.created[0]!.reviewRound).toBe(2);
  });

  test("drops orders when issue closed, PR closed, or assignee removed; leaves orders untouched on read error", async () => {
    const orphan = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 50, assignee: "departed" }).order;
    const closedIssue = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 51, assignee: "finn" }).order;
    const closedPr = queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 300, prHead: HEAD1, assignee: "finn" }).order;
    const kept = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 52, assignee: "finn" }).order;

    gh.issues.set("org/anima", [{ repo: "org/anima", number: 52, labels: ["orca:approved", "assigned:finn"] }]);
    gh.prs.set("org/anima", []);

    const res = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
    });
    expect(res.errors).toEqual([]);
    const droppedIds = new Set(res.dropped.map((o) => o.orderId));
    expect(droppedIds.has(orphan.orderId)).toBe(true);
    expect(droppedIds.has(closedIssue.orderId)).toBe(true);
    expect(droppedIds.has(closedPr.orderId)).toBe(true);
    expect(droppedIds.has(kept.orderId)).toBe(false);
    expect(queue.get(kept.orderId)?.state).toBe("open");

    // Failed GitHub read must never drop existing orders (fail closed).
    gh.failIssuesRepo = "org/anima";
    const errRes = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
    });
    expect(errRes.errors).toHaveLength(1);
    expect(queue.get(kept.orderId)?.state).toBe("open");
  });

  test("empty knownAgents skips assignee-removal pass and claimed missing assignee is handed off instead of dropped", async () => {
    const openOrder = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 61, assignee: "finn" }).order;
    const claimedOrder = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 62, assignee: "departed" }).order;
    queue.claim(claimedOrder.orderId, "departed");

    gh.issues.set("org/anima", [
      { repo: "org/anima", number: 61, labels: ["orca:approved"] },
      { repo: "org/anima", number: 62, labels: ["orca:approved"] },
    ]);
    gh.prs.set("org/anima", []);

    // Empty roster (e.g. roster read failure) must drop zero orders even if GitHub fails too.
    gh.failIssuesRepo = "org/anima";
    gh.failPrsRepo = "org/anima";
    const emptyRosterRes = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(),
    });
    expect(emptyRosterRes.dropped).toHaveLength(0);
    expect(queue.get(openOrder.orderId)?.state).toBe("open");
    expect(queue.get(claimedOrder.orderId)?.state).toBe("claimed");

    // Non-empty roster without "departed": claimed order is handed off to unassigned open order, not lost.
    gh.failIssuesRepo = null;
    gh.failPrsRepo = null;
    const activeRes = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
    });
    expect(queue.get(claimedOrder.orderId)?.state).toBe("dropped");
    const handoffOrder = activeRes.created.find((o) => o.issue === 62);
    expect(handoffOrder).toBeDefined();
    expect(handoffOrder?.state).toBe("open");
    expect(handoffOrder?.assignee).toBeNull();
    expect(handoffOrder?.handoffNote).toContain("departed");
  });

  test("recreates implement order on next scan when prior order was dropped or completed without merging", async () => {
    gh.issues.set("org/anima", [{ repo: "org/anima", number: 70, labels: ["orca:approved"] }]);
    gh.prs.set("org/anima", []);

    const scan1 = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
    });
    expect(scan1.created).toHaveLength(1);
    const firstOrder = scan1.created[0]!;

    // Dropping the order allows the next scan to recreate an open order while issue stays approved.
    queue.drop(firstOrder.orderId, "manual drop");
    const scan2 = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
    });
    expect(scan2.created).toHaveLength(1);
    expect(scan2.created[0]!.orderId).not.toBe(firstOrder.orderId);

    // An unassigned scanned order is immediately pullable via pullAndClaim.
    const pulled = queue.pullAndClaim("finn");
    expect(pulled?.orderId).toBe(scan2.created[0]!.orderId);
  });
});
