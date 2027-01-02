import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghOrderScannerGitHub } from "../../src/work/gh-adapter";
import type { ReviewInfo } from "../../src/work/evidence";
import { EMPTY_DIFF_REASON, WorkOrderQueue } from "../../src/work/order-queue";
import { HIGH_PRIORITY, REVIEW_CR_PRIORITY } from "../../src/work/priority";
import {
  computeStaleClaimTimeoutMs,
  scanWorkOrders,
  STALE_CLAIM_GRACE_MS,
  startWorkOrderScanner,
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
  reviews = new Map<string, ReviewInfo[]>();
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

  async readPrReviews(repo: string, number: number): Promise<ReviewInfo[]> {
    return this.reviews.get(`${repo}#${number}`) ?? [];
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
    // Every open pull request has a check order, even one with no review yet (#1135).
    expect(first.created).toHaveLength(3);

    const impl = first.created.find((o) => o.kind === "implement")!;
    expect(impl.issue).toBe(101);
    expect(impl.assignee).toBe("finn");
    expect(impl.priority).toBe(100);

    const resolve = first.created.find((o) => o.kind === "resolve-review" && o.prNumber === 201)!;
    expect(resolve.prHead).toBe(HEAD1);
    expect(resolve.reviewRound).toBe(1);
    expect(resolve.assignee).toBe("finn");
    // A pull request with no review and no approval still gets its check order.
    const cleanCheck = first.created.find((o) => o.kind === "resolve-review" && o.prNumber === 202)!;
    expect(cleanCheck.assignee).toBe("cleo");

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

  test("an approved issue older than a week gets priority over newer issues and PR checks", async () => {
    const now = Date.parse("2026-12-21T12:00:00Z");
    gh.issues.set("org/anima", [
      { repo: "org/anima", number: 111, labels: ["orca:approved"], createdAt: "2026-12-01T00:00:00Z" },
      { repo: "org/anima", number: 112, labels: ["orca:approved"], createdAt: "2026-12-20T00:00:00Z" },
      { repo: "org/anima", number: 113, labels: ["orca:approved", "orca:high-priority"], createdAt: "2026-12-01T00:00:00Z" },
      { repo: "org/anima", number: 114, labels: ["orca:approved"], createdAt: "2026-12-14T12:00:00Z" },
      { repo: "org/anima", number: 115, labels: ["orca:approved"] },
    ]);
    const res = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      now: () => now,
    });
    expect(res.errors).toEqual([]);
    const priorities = new Map(res.created.filter((o) => o.kind === "implement").map((o) => [o.issue, o.priority]));
    expect(priorities.get(111)).toBe(50);
    expect(priorities.get(112)).toBe(0);
    expect(priorities.get(113)).toBe(150);
    expect(priorities.get(114)).toBe(0);
    expect(priorities.get(115)).toBe(0);
  });

  test("an aged implement order is pulled before an unassigned resolve-review check", async () => {
    const now = Date.parse("2026-12-21T12:00:00Z");
    gh.issues.set("org/anima", [
      { repo: "org/anima", number: 121, labels: ["orca:approved"], createdAt: "2026-12-01T00:00:00Z" },
    ]);
    await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      now: () => now,
    });
    queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 221, prHead: HEAD1, priority: 10, reviewRound: 1 });
    const pulled = queue.pullAndClaim("finn", "work");
    expect(pulled?.kind).toBe("implement");
    expect(pulled?.issue).toBe(121);
    expect(pulled?.priority).toBe(50);
  });

  test("enqueues the next check order when the first check order finished, even before new feedback", async () => {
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
    // The check loop keeps one active check order per open pull request: the next check is queued at round 2.
    expect(round2.created).toHaveLength(1);
    expect(round2.created[0]!.prNumber).toBe(205);
    expect(round2.created[0]!.reviewRound).toBe(2);
    expect(round2.blocked).toEqual([]);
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

  test("ghOrderScannerGitHub parses issues, skips backlog, marks open-PR issues, and reads PR feedback", async () => {
    const calls: string[][] = [];
    const adapter = ghOrderScannerGitHub(async (args) => {
      calls.push(args);
      if (args[0] === "issue" && args[1] === "list") {
        return JSON.stringify([
          { number: 1, title: "Ready issue", labels: [{ name: "orca:approved" }, { name: "assigned:finn" }], createdAt: "2026-12-01T08:00:00Z" },
          { number: 2, title: "Has open PR", labels: [{ name: "orca:approved" }] },
          { number: 3, title: "Backlog draft", labels: [{ name: "orca:approved" }, { name: "orca:backlog" }] },
        ]);
      }
      if (args[0] === "pr" && args[1] === "list") {
        return JSON.stringify([
          { number: 10, headRefName: "finn/2-fix", headRefOid: HEAD1, title: "fix", body: "Closes #2", author: { login: "finn-bot" }, isDraft: false, labels: [] },
        ]);
      }
      if (args[0] === "issue" && args[1] === "view") {
        return JSON.stringify({ state: "OPEN", labels: [{ name: "orca:approved" }] });
      }
      if (args[1] === "repos/org/anima/pulls/10") {
        return JSON.stringify({
          number: 10, state: "open", html_url: "https://example.invalid/10",
          head: { sha: HEAD1, ref: "finn/2-fix" }, base: { ref: "master", repo: { full_name: "org/anima" } },
          body: "Closes #2", user: { login: "finn-bot" },
        });
      }
      if (args[1]?.startsWith("repos/org/anima/pulls/10/reviews")) {
        return JSON.stringify([
          { id: 1, state: "CHANGES_REQUESTED", commit_id: HEAD1, submitted_at: "2026-12-12T10:00:00Z", user: { login: "cleo-bot", type: "Bot" }, html_url: "" },
        ]);
      }
      if (args[0] === "api" && args[1] === "graphql") {
        return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: false }] } } } } });
      }
      if (args[0] === "pr" && args[1] === "view") {
        return JSON.stringify({ statusCheckRollup: [] });
      }
      throw new Error(`unexpected gh args: ${args.join(" ")}`);
    }, { reviewerLogins: ["cleo-bot"] });

    const issues = await adapter.listApprovedIssues("org/anima");
    expect(issues.map((i) => ({ number: i.number, hasOpenPr: i.hasOpenPr, createdAt: i.createdAt }))).toEqual([
      { number: 1, hasOpenPr: false, createdAt: "2026-12-01T08:00:00Z" },
      { number: 2, hasOpenPr: true, createdAt: undefined },
    ]);
    const feedback = await adapter.readPrFeedback("org/anima", 10);
    expect(feedback.changeRequests).toBe(1);
    expect(feedback.unresolvedComments).toBe(1);
    expect(feedback.reviewRound).toBe(1);
    expect(await adapter.isIssueOpenAndApproved("org/anima", 1)).toEqual({ open: true, approved: true });
    expect(calls.length).toBeGreaterThanOrEqual(5);
  });

  test("ghOrderScannerGitHub uses closingIssuesReferences + branch prefix only and fails closed on truncated lists", async () => {
    const adapter = ghOrderScannerGitHub(async (args) => {
      if (args[0] === "issue" && args[1] === "list") {
        return JSON.stringify([
          { number: 5, title: "Target", labels: [{ name: "orca:approved" }] },
        ]);
      }
      if (args[0] === "pr" && args[1] === "list") {
        // Mentions "src/work/5" in body only — must NOT falsely mark issue #5 as having an open PR.
        return JSON.stringify([
          { number: 99, headRefName: "finn/other", body: "touched src/work/5", closingIssuesReferences: [] },
        ]);
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    });
    const issues = await adapter.listApprovedIssues("org/anima");
    expect(issues).toHaveLength(1);
    expect(issues[0]!.hasOpenPr).toBe(false);

    // 500 items hits the limit and must throw (fail closed) rather than silently truncating.
    const fullAdapter = ghOrderScannerGitHub(async (args) => {
      if (args[0] === "issue" && args[1] === "list") {
        return JSON.stringify(Array.from({ length: 500 }, (_, i) => ({
          number: i + 1,
          labels: [{ name: "orca:approved" }],
        })));
      }
      if (args[0] === "pr" && args[1] === "list") return JSON.stringify([]);
      throw new Error(`unexpected args: ${args.join(" ")}`);
    });
    await expect(fullAdapter.listApprovedIssues("org/anima")).rejects.toThrow(/truncated/i);
  });

  test("startWorkOrderScanner runs initial scan and stop() awaits in-flight scan before closing queue", async () => {
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const gatedGh: OrderScannerGitHub = {
      async listApprovedIssues() {
        await gate;
        return [{ repo: "org/anima", number: 88, labels: ["orca:approved"] }];
      },
      async listOpenPrs() { return []; },
      async readPrFeedback() { throw new Error("unused"); },
    };

    const stop = startWorkOrderScanner({
      queue,
      github: gatedGh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      intervalMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 15));
    let stopResolved = false;
    const stopPromise = stop().then(() => { stopResolved = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(stopResolved).toBe(false);

    releaseRead();
    await stopPromise;
    expect(stopResolved).toBe(true);
  });

  test("reclaims stale claimed orders once on timeout and drops on repeat timeout", async () => {
    let nowMs = 1_700_000_000_000;
    const timedDb = join(dir, "timed-work.db");
    const timedQueue = WorkOrderQueue.open(timedDb, { now: () => nowMs });
    try {
      const ord = timedQueue.enqueue({ kind: "implement", repo: "org/anima", issue: 91, assignee: "finn" }).order;
      gh.issues.set("org/anima", [{ repo: "org/anima", number: 91, labels: ["orca:approved"] }]);
      expect(timedQueue.pullAndClaim("finn")?.orderId).toBe(ord.orderId);

      // Before timeout: claimed order remains claimed.
      nowMs += 60_000;
      const beforeTimeout = await scanWorkOrders({
        queue: timedQueue,
        github: gh,
        repos: ["org/anima"],
        knownAgents: new Set(["finn"]),
        staleClaimTimeoutMs: 600_000,
        now: () => nowMs,
      });
      expect(beforeTimeout.requeued).toEqual([]);
      expect(timedQueue.get(ord.orderId)?.state).toBe("claimed");

      // Claim heartbeat renewal keeps an active session alive even across wall intervals.
      nowMs += 500_000;
      expect(timedQueue.renewClaim(ord.orderId, "finn")).toBe(true);
      nowMs += 100_000;
      const renewedScan = await scanWorkOrders({
        queue: timedQueue,
        github: gh,
        repos: ["org/anima"],
        knownAgents: new Set(["finn"]),
        staleClaimTimeoutMs: 600_000,
        now: () => nowMs,
      });
      expect(renewedScan.requeued).toEqual([]);
      expect(timedQueue.get(ord.orderId)?.state).toBe("claimed");

      // Threshold helper adds STALE_CLAIM_GRACE_MS cleanly above sessionWallMs.
      expect(computeStaleClaimTimeoutMs(600_000)).toBe(600_000 + STALE_CLAIM_GRACE_MS);

      // Past timeout (1st time): requeued back to open for same assignee.
      nowMs += 600_000;
      const firstTimeout = await scanWorkOrders({
        queue: timedQueue,
        github: gh,
        repos: ["org/anima"],
        knownAgents: new Set(["finn"]),
        staleClaimTimeoutMs: 600_000,
        now: () => nowMs,
      });
      expect(firstTimeout.requeued.map((o) => o.orderId)).toEqual([ord.orderId]);
      expect(timedQueue.get(ord.orderId)?.state).toBe("open");
      expect(timedQueue.get(ord.orderId)?.assignee).toBe("finn");

      // Claim again and time out a 2nd time -> dropped cleanly.
      expect(timedQueue.pullAndClaim("finn")?.orderId).toBe(ord.orderId);
      nowMs += 700_000;
      const secondTimeout = await scanWorkOrders({
        queue: timedQueue,
        github: gh,
        repos: ["org/anima"],
        knownAgents: new Set(["finn"]),
        staleClaimTimeoutMs: 600_000,
        now: () => nowMs,
      });
      expect(secondTimeout.dropped.map((o) => o.orderId)).toEqual([ord.orderId]);
      expect(timedQueue.get(ord.orderId)?.state).toBe("dropped");
    } finally {
      timedQueue.close();
    }
  });

  test("skips creating implement orders for issues still owned by a live legacy work", async () => {
    gh.issues.set("org/anima", [
      { repo: "org/anima", number: 401, labels: ["orca:approved"] },
      { repo: "org/anima", number: 402, labels: ["orca:approved"] },
    ]);
    const res = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      hasLiveLegacyWork: (_repo, issue) => issue === 401,
    });
    expect(res.created.map((o) => o.issue)).toEqual([402]);
    expect(res.skippedLegacy).toBe(1);
  });

  test("an assigned: or claimed: label holds the issue unless it names a configured author", async () => {
    gh.issues.set("org/anima", [
      { repo: "org/anima", number: 301, labels: ["orca:approved", "claimed:lumina"] },
      { repo: "org/anima", number: 302, labels: ["orca:approved", "assigned:finn"] },
    ]);
    await scanWorkOrders({
      queue, github: gh, repos: ["org/anima"],
      knownAgents: ["finn", "lumina"], labelAgents: ["finn"],
    });
    expect(queue.list({ state: "open" }).map((o) => [o.issue, o.assignee])).toEqual([[302, "finn"]]);

    // The wider lane still keeps what one of its agents claimed.
    const enq = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 303 });
    queue.claim(enq.order.orderId, "lumina");
    gh.issues.set("org/anima", [{ repo: "org/anima", number: 303, labels: ["orca:approved"] }]);
    await scanWorkOrders({ queue, github: gh, repos: ["org/anima"], knownAgents: ["finn", "lumina"], labelAgents: ["finn"] });
    expect(queue.list({ state: "claimed" }).map((o) => [o.issue, o.assignee])).toEqual([[303, "lumina"]]);
  });

  test("creates review orders idempotently for open non-draft PRs, excludes the PR author, and retires stale heads (#935)", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 501, headSha: HEAD1, authorLogin: "carin-bot", state: "open", merged: false },
      { repo: "org/anima", number: 502, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false, isDraft: true },
    ]);
    gh.feedback.set("org/anima#501", { headSha: HEAD1, state: "open", merged: false, authorLogin: "carin-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    gh.feedback.set("org/anima#502", { headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });

    const reviewers = [
      { agent: "carin", login: "carin-bot" },
      { agent: "samus", login: "samus-bot" },
      { agent: "miriam", login: "miriam-bot" },
    ];
    const scan = () =>
      scanWorkOrders({
        queue,
        github: gh,
        repos: ["org/anima"],
        knownAgents: new Set(["finn"]),
        actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus", "miriam-bot": "miriam" },
        reviewers,
        requiredReviews: 2,
      } as never);

    const first = await scan();
    const openReviews = queue.list({ kind: "review", state: "open" });
    expect(openReviews).toHaveLength(2);
    expect(first.created.filter((o) => o.kind === "review")).toHaveLength(2);
    expect(openReviews.every((o) => o.prNumber === 501 && o.prHead === HEAD1)).toBe(true);
    // Every review order is assigned to a named reviewer; the PR author (carin) is never assigned.
    expect(openReviews.map((o) => o.assignee).sort()).toEqual(["miriam", "samus"]);
    // Author of PR #501 (carin) cannot pull review orders for PR #501; samus and miriam can.
    expect(queue.pullAndClaim("carin", "review")).toBeNull();
    expect(queue.pullAndClaim("samus", "review")?.prNumber).toBe(501);

    // Repeat scan creates no duplicate review orders.
    const second = await scan();
    expect(second.created).toHaveLength(0);
    expect(queue.list({ kind: "review", state: ["open", "claimed"] })).toHaveLength(2);

    // Force-push changes HEAD1 -> HEAD2: old open & claimed review orders drop and fresh ones are created for HEAD2.
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 501, headSha: HEAD2, authorLogin: "carin-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#501", { headSha: HEAD2, state: "open", merged: false, authorLogin: "carin-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    const afterPush = await scan();
    expect(afterPush.dropped.filter((o) => o.kind === "review" && o.prHead === HEAD1)).toHaveLength(2);
    const activeHead2 = queue.list({ kind: "review", state: "open" });
    expect(activeHead2).toHaveLength(2);
    expect(activeHead2.every((o) => o.prHead === HEAD2)).toBe(true);
  });

  test("pre-assigns standing CHANGES_REQUESTED holders on a new head at REVIEW_CR_PRIORITY without colliding (#935)", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 601, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false, labels: ["orca:high-priority"] },
      { repo: "org/anima", number: 602, headSha: HEAD2, authorLogin: "samus-bot", state: "open", merged: false, labels: ["orca:high-priority"] },
    ]);
    gh.feedback.set("org/anima#601", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    gh.feedback.set("org/anima#602", { headSha: HEAD2, state: "open", merged: false, authorLogin: "samus-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    // Two independent reviewers hold standing CHANGES_REQUESTED on HEAD1 of PR #601.
    gh.reviews.set("org/anima#601", [
      { id: 1, state: "CHANGES_REQUESTED", commitId: HEAD1, authorLogin: "carin-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:00:00Z", body: "fix" },
      { id: 2, state: "CHANGES_REQUESTED", commitId: HEAD1, authorLogin: "samus-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:01:00Z", body: "fix" },
    ]);

    await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus" },
      reviewers: [
        { agent: "carin", login: "carin-bot" },
        { agent: "samus", login: "samus-bot" },
      ],
      requiredReviews: 2,
    } as never);

    const targeted = queue.list({ kind: "review", state: "open" }).filter((o) => o.prNumber === 601);
    expect(targeted).toHaveLength(2);
    expect(targeted.map((o) => o.assignee).sort()).toEqual(["carin", "samus"]);
    expect(targeted.every((o) => o.priority === REVIEW_CR_PRIORITY && REVIEW_CR_PRIORITY > HIGH_PRIORITY)).toBe(true);

    // High-priority general order for #602 cannot jump ahead of carin's targeted CR order on #601.
    const carinPull = queue.pullAndClaim("carin", "review");
    expect(carinPull?.prNumber).toBe(601);
    expect(carinPull?.assignee).toBe("carin");

    // samus's targeted order on #601 cannot be claimed by another reviewer (miriam).
    const samusOrder = targeted.find((o) => o.assignee === "samus")!;
    expect(queue.claim(samusOrder.orderId, "miriam", "review")).toEqual({
      ok: false,
      reason: "assigned-to-other",
      order: expect.objectContaining({ orderId: samusOrder.orderId }),
    });
  });

  test("assigns the remaining slot to another reviewer when a COMMENTED review counted (#935)", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 603, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false, labels: [] },
    ]);
    gh.feedback.set("org/anima#603", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    gh.reviews.set("org/anima#603", [
      { id: 1, state: "COMMENTED", commitId: HEAD2, authorLogin: "carin-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:00:00Z", body: "note" },
    ]);
    const deps = {
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus" },
      reviewers: [
        { agent: "carin", login: "carin-bot" },
        { agent: "samus", login: "samus-bot" },
      ],
      requiredReviews: 2,
    } as never;
    await scanWorkOrders(deps);
    const open = queue.list({ kind: "review", state: "open" }).filter((o) => o.prNumber === 603);
    expect(open).toHaveLength(1);
    expect(open[0]!.assignee).toBe("samus");
  });

  test("claimed slots are kept and a reviewer who reviewed the current head gets no new order (#935)", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 604, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false, labels: [] },
    ]);
    gh.feedback.set("org/anima#604", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    const deps = {
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus", "miriam-bot": "miriam" },
      reviewers: [
        { agent: "carin", login: "carin-bot" },
        { agent: "samus", login: "samus-bot" },
        { agent: "miriam", login: "miriam-bot" },
      ],
      requiredReviews: 3,
    } as never;

    await scanWorkOrders(deps);
    // Three required slots, each assigned to a different reviewer.
    const initial = queue.list({ kind: "review", state: "open" }).filter((o) => o.prNumber === 604);
    expect(initial.map((o) => o.assignee).sort()).toEqual(["carin", "miriam", "samus"]);
    // Claim samus's order.
    const claimedSlot0 = queue.pullAndClaim("samus", "review");
    expect(claimedSlot0?.assignee).toBe("samus");
    expect(claimedSlot0?.reviewRound).toBe(0);

    // Drop an open order and rescan while samus holds his claim: the dropped slot is reassigned to its reviewer only.
    const openSlot = queue.list({ kind: "review", state: "open" }).find((o) => o.prNumber === 604)!;
    const droppedAssignee = openSlot.assignee;
    queue.drop(openSlot.orderId, "dropped: slot test");
    await scanWorkOrders(deps);
    const active = queue.list({ kind: "review", state: ["open", "claimed"] }).filter((o) => o.prNumber === 604);
    expect(active).toHaveLength(3);
    expect(active.map((o) => o.assignee).sort()).toEqual(["carin", "miriam", "samus"]);
    expect(active.filter((o) => o.state === "open").some((o) => o.assignee === droppedAssignee)).toBe(true);
    expect(active.every((o) => o.reviewRound === 0)).toBe(true);

    // When carin submits a review on HEAD2 externally, carin's open order is dropped and not recreated.
    gh.reviews.set("org/anima#604", [
      { id: 2, state: "APPROVED", commitId: HEAD2, authorLogin: "carin-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:05:00Z", body: "lgtm" },
    ]);
    await scanWorkOrders(deps);
    const stillOpen = queue.list({ kind: "review", state: ["open", "claimed"] }).filter((o) => o.prNumber === 604);
    expect(stillOpen.some((o) => o.assignee === "carin")).toBe(false);
    expect(stillOpen).toHaveLength(2);
    expect(queue.pullAndClaim("carin", "review")).toBeNull();
  });

  test("assigns one order per required reviewer and recreates a dropped slot for its reviewer at round 0 (#935)", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 605, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false, labels: [] },
    ]);
    gh.feedback.set("org/anima#605", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    const deps = {
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus" },
      reviewers: [
        { agent: "carin", login: "carin-bot" },
        { agent: "samus", login: "samus-bot" },
      ],
      requiredReviews: 2,
    } as never;

    await scanWorkOrders(deps);
    const open = queue.list({ kind: "review", state: "open" }).filter((o) => o.prNumber === 605);
    expect(open).toHaveLength(2);
    expect(open.map((o) => o.assignee).sort()).toEqual(["carin", "samus"]);
    expect(open.every((o) => o.reviewRound === 0)).toBe(true);

    // A second scan creates no duplicates while both orders are active.
    const second = await scanWorkOrders(deps);
    expect(second.created).toHaveLength(0);

    // A dropped slot comes back for the reviewer who no longer has an active order on this head.
    const samusOrder = open.find((o) => o.assignee === "samus")!;
    queue.drop(samusOrder.orderId, "dropped: slot test");
    const third = await scanWorkOrders(deps);
    expect(third.created).toHaveLength(1);
    expect(third.created[0]!.assignee).toBe("samus");
    expect(third.created[0]!.reviewRound).toBe(0);
  });

  test("skips and drops open targeted CR orders once that reviewer already reviewed the current head (#935)", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 606, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false, labels: [] },
    ]);
    gh.feedback.set("org/anima#606", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    gh.reviews.set("org/anima#606", [
      { id: 1, state: "CHANGES_REQUESTED", commitId: HEAD1, authorLogin: "miriam-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:00:00Z", body: "fix" },
    ]);
    const deps = {
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus", "miriam-bot": "miriam" },
      reviewers: [
        { agent: "carin", login: "carin-bot" },
        { agent: "samus", login: "samus-bot" },
        { agent: "miriam", login: "miriam-bot" },
      ],
      requiredReviews: 2,
    } as never;

    await scanWorkOrders(deps);
    const targetedBefore = queue.list({ kind: "review", state: "open" }).find((o) => o.prNumber === 606 && o.assignee === "miriam");
    expect(targetedBefore).toBeDefined();

    // Once miriam submits a review on HEAD2, her open targeted CR order must be dropped and not recreated.
    gh.reviews.set("org/anima#606", [
      { id: 1, state: "CHANGES_REQUESTED", commitId: HEAD1, authorLogin: "miriam-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:00:00Z", body: "fix" },
      { id: 2, state: "COMMENTED", commitId: HEAD2, authorLogin: "miriam-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:05:00Z", body: "noted" },
    ]);

    const res = await scanWorkOrders(deps);
    expect(res.dropped.some((o) => o.orderId === targetedBefore!.orderId)).toBe(true);
    const activeAfter = queue.list({ kind: "review", state: ["open", "claimed"] }).filter((o) => o.prNumber === 606);
    expect(activeAfter).toHaveLength(1);
    expect(activeAfter[0]!.assignee).toBe("carin");
    expect(queue.pullAndClaim("miriam", "review")).toBeNull();
  });

  test("trims excess open general slots and keeps skippedDuplicates at 0 when neededGeneral is zero (#935)", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 607, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false, labels: [] },
    ]);
    gh.feedback.set("org/anima#607", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    const deps = {
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus", "miriam-bot": "miriam" },
      reviewers: [
        { agent: "carin", login: "carin-bot" },
        { agent: "samus", login: "samus-bot" },
        { agent: "miriam", login: "miriam-bot" },
      ],
      requiredReviews: 2,
    } as never;

    await scanWorkOrders(deps);
    expect(queue.list({ kind: "review", state: "open" }).filter((o) => o.prNumber === 607)).toHaveLength(2);

    // One external review lowers neededGeneral from 2 to 1: trim one excess open slot and count 1 kept slot.
    gh.reviews.set("org/anima#607", [
      { id: 1, state: "APPROVED", commitId: HEAD2, authorLogin: "carin-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:05:00Z", body: "lgtm" },
    ]);
    const partial = await scanWorkOrders(deps);
    expect(partial.dropped.filter((o) => o.prNumber === 607)).toHaveLength(1);
    // 1 kept review slot + 1 active check order for the pull request (#1135).
    expect(partial.skippedDuplicates).toBe(2);
    const remainingOpen = queue.list({ kind: "review", state: "open" }).filter((o) => o.prNumber === 607);
    expect(remainingOpen).toHaveLength(1);
    expect(remainingOpen[0]!.reviewRound).toBe(0);

    // Second external review drops neededGeneral to 0: trim remaining open slot and keep skippedDuplicates at 0.
    gh.reviews.set("org/anima#607", [
      { id: 1, state: "APPROVED", commitId: HEAD2, authorLogin: "carin-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:05:00Z", body: "lgtm" },
      { id: 2, state: "COMMENTED", commitId: HEAD2, authorLogin: "samus-bot", authorType: "Bot", url: "", submittedAt: "2026-12-18T00:06:00Z", body: "ok" },
    ]);
    const satisfied = await scanWorkOrders(deps);
    expect(satisfied.dropped.filter((o) => o.prNumber === 607)).toHaveLength(1);
    // Only the active check order for the pull request remains a duplicate (#1135).
    expect(satisfied.skippedDuplicates).toBe(1);
    expect(queue.list({ kind: "review", state: ["open", "claimed"] }).filter((o) => o.prNumber === 607)).toHaveLength(0);
  });

  test("scans reviewRepos independently of repos without duplicating shared listOpenPrs calls (#935)", async () => {
    gh.issues.set("org/extra", [{ repo: "org/extra", number: 91, title: "Ignored issue", labels: ["orca:approved"] }]);
    gh.prs.set("org/extra", [
      {
        repo: "org/extra",
        number: 701,
        headSha: HEAD1,
        authorLogin: "finn-bot",
        state: "open",
        merged: false,
        createdAt: "2026-12-18T01:00:00Z",
        assignees: ["carin-bot"],
      },
    ]);
    gh.prs.set("org/anima", [
      {
        repo: "org/anima",
        number: 702,
        headSha: HEAD2,
        authorLogin: "finn-bot",
        state: "open",
        merged: false,
        createdAt: "2026-12-18T01:00:00Z",
        assignees: ["carin-bot"],
      },
    ]);
    gh.feedback.set("org/anima#702", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    let listPrCalls = 0;
    const origListOpenPrs = gh.listOpenPrs.bind(gh);
    gh.listOpenPrs = async (repo: string) => {
      listPrCalls += 1;
      return origListOpenPrs(repo);
    };

    await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima"],
      reviewRepos: ["org/anima", "org/extra"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" },
      reviewers: [{ agent: "carin", login: "carin-bot" }],
      requiredReviews: 1,
    } as never);

    expect(listPrCalls).toBe(2);
    expect(queue.list({ kind: "implement", repo: "org/extra" })).toHaveLength(0);
    expect(queue.list({ kind: "review", repo: "org/extra", state: "open" })).toHaveLength(1);
    expect(queue.list({ kind: "review", repo: "org/anima", state: "open" })).toHaveLength(1);
  });

  test("drops review orders for repos outside reviewRepos once their pull request closes (#935)", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 801, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false, createdAt: "2026-12-18T01:00:00Z", assignees: [] },
    ]);
    gh.feedback.set("org/anima#801", { headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    const base = {
      queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]), actorToAgent: { "finn-bot": "finn" },
      reviewers: [{ agent: "carin", login: "carin-bot" }], requiredReviews: 1,
    };
    await scanWorkOrders(base as never);
    expect(queue.list({ kind: "review", repo: "org/anima", state: "open" })).toHaveLength(1);

    gh.prs.set("org/anima", []);
    await scanWorkOrders({ ...base, reviewRepos: ["org/other"] } as never);
    expect(queue.list({ kind: "review", repo: "org/anima", state: "open" })).toHaveLength(0);
  });

  test("does not restart transient retries for a reviewer whose retry chain on the head is spent", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 608, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#608", { headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    // miriam burned all five attempts on HEAD1 as transient failures; samus failed only once.
    for (let round = 0; round <= 4; round++) {
      const ord = queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 608, prHead: HEAD1, reviewRound: round, assignee: "miriam" }).order;
      queue.drop(ord.orderId, "dropped: retry after Concurrency limit reached");
    }
    const samusFailed = queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 608, prHead: HEAD1, reviewRound: 0, assignee: "samus" }).order;
    queue.drop(samusFailed.orderId, "dropped: retry after Concurrency limit reached");

    const deps = {
      queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "miriam-bot": "miriam", "samus-bot": "samus" },
      reviewers: [
        { agent: "miriam", login: "miriam-bot" },
        { agent: "samus", login: "samus-bot" },
      ],
      requiredReviews: 2,
    };
    const scan = await scanWorkOrders(deps as never);
    const open = queue.list({ kind: "review", state: "open" }).filter((o) => o.prNumber === 608);
    expect(open.map((o) => o.assignee)).toEqual(["samus"]);
    expect(scan.created.filter((o) => o.kind === "review" && o.prNumber === 608).map((o) => o.assignee)).toEqual(["samus"]);

    // A new head starts a fresh retry budget for miriam.
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 608, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#608", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    await scanWorkOrders(deps as never);
    const fresh = queue.list({ kind: "review", state: "open" }).filter((o) => o.prNumber === 608);
    expect(fresh.map((o) => o.assignee).sort()).toEqual(["miriam", "samus"]);
  });

  test("does not let an active order for an exhausted reviewer fill a coverage slot", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 609, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#609", { headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    for (let round = 0; round <= 4; round++) {
      const ord = queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 609, prHead: HEAD1, reviewRound: round, assignee: "miriam" }).order;
      queue.drop(ord.orderId, "dropped: retry after Concurrency limit reached");
    }
    // A concurrent scan/runner race can leave an active order for miriam on the same head.
    queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 609, prHead: HEAD1, reviewRound: 0, assignee: "miriam" });
    queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 609, prHead: HEAD1, reviewRound: 0, assignee: "samus" });
    const deps = {
      queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "miriam-bot": "miriam", "samus-bot": "samus", "carin-bot": "carin" },
      reviewers: [
        { agent: "miriam", login: "miriam-bot" },
        { agent: "samus", login: "samus-bot" },
        { agent: "carin", login: "carin-bot" },
      ],
      requiredReviews: 2,
    };
    const scan = await scanWorkOrders(deps as never);
    expect(scan.created.filter((o) => o.kind === "review" && o.prNumber === 609).map((o) => o.assignee)).toEqual(["carin"]);
  });

  test("trims the newest excess open review order before the older ones", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 611, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#611", { headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    let nowMs = Date.parse("2026-12-20T00:00:00Z");
    const timedQueue = WorkOrderQueue.open(join(dir, "timed.db"), { now: () => nowMs });
    try {
      timedQueue.enqueue({ kind: "review", repo: "org/anima", prNumber: 611, prHead: HEAD1, assignee: "carin" });
      nowMs += 1_000;
      timedQueue.enqueue({ kind: "review", repo: "org/anima", prNumber: 611, prHead: HEAD1, assignee: "samus" });
      nowMs += 1_000;
      timedQueue.enqueue({ kind: "review", repo: "org/anima", prNumber: 611, prHead: HEAD1, assignee: "miriam" });
      const deps = {
        queue: timedQueue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]),
        actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus", "miriam-bot": "miriam" },
        reviewers: [
          { agent: "carin", login: "carin-bot" },
          { agent: "samus", login: "samus-bot" },
          { agent: "miriam", login: "miriam-bot" },
        ],
        requiredReviews: 2,
      };
      const scan = await scanWorkOrders(deps as never);
      expect(scan.dropped.filter((o) => o.prNumber === 611).map((o) => o.assignee)).toEqual(["miriam"]);
      const open = timedQueue.list({ kind: "review", state: "open" }).filter((o) => o.prNumber === 611).map((o) => o.assignee);
      expect(open.sort()).toEqual(["carin", "samus"]);
    } finally {
      timedQueue.close();
    }
  });

  test("falls back to other reviewer logins when the author's actor maps to a shared agent", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 612, headSha: HEAD1, authorLogin: "shared-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#612", { headSha: HEAD1, state: "open", merged: false, authorLogin: "shared-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    const deps = {
      queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["shared"]),
      actorToAgent: { "shared-bot": "shared" },
      reviewers: [
        { agent: "shared", login: "shared-bot" },
        { agent: "shared", login: "shared-alt-bot" },
      ],
      requiredReviews: 1,
    };
    const scan = await scanWorkOrders(deps as never);
    const created = scan.created.filter((o) => o.kind === "review" && o.prNumber === 612);
    expect(created.map((o) => o.assignee)).toEqual(["shared"]);
  });

  test("tries the next eligible reviewer when a review enqueue loses a duplicate race", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 610, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/anima#610", { headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    const deps = {
      queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus" },
      reviewers: [{ agent: "carin", login: "carin-bot" }, { agent: "samus", login: "samus-bot" }],
      requiredReviews: 1,
    };
    const original = queue.enqueue.bind(queue);
    let swallowed = false;
    queue.enqueue = ((input: Parameters<typeof queue.enqueue>[0]) => {
      if (!swallowed && input.kind === "review") {
        swallowed = true;
        return { created: false } as ReturnType<typeof queue.enqueue>;
      }
      return original(input);
    }) as typeof queue.enqueue;
    try {
      const scan = await scanWorkOrders(deps as never);
      const open = queue.list({ kind: "review", state: ["open", "claimed"] }).filter((o) => o.prNumber === 610);
      expect(open).toHaveLength(1);
      expect(scan.created.filter((o) => o.kind === "review" && o.prNumber === 610)).toHaveLength(1);
      expect(scan.skippedDuplicates).toBe(1);
    } finally {
      queue.enqueue = original;
    }
  });

  test("honors reviewNotBefore and reviewAssignee gating and drops out-of-scope open review orders (#935)", async () => {
    const cutoff = Date.parse("2026-12-18T01:00:00Z");
    gh.prs.set("org/anima", [
      {
        repo: "org/anima",
        number: 703,
        headSha: HEAD1,
        authorLogin: "finn-bot",
        state: "open",
        merged: false,
        createdAt: "2026-12-18T00:30:00Z",
        assignees: ["lane-bot"],
      },
      {
        repo: "org/anima",
        number: 704,
        headSha: HEAD1,
        authorLogin: "finn-bot",
        state: "open",
        merged: false,
        createdAt: "2026-12-18T02:00:00Z",
        assignees: ["other-bot"],
      },
      {
        repo: "org/anima",
        number: 705,
        headSha: HEAD2,
        authorLogin: "finn-bot",
        state: "open",
        merged: false,
        createdAt: "2026-12-18T02:00:00Z",
        assignees: ["Lane-Bot"],
      },
    ]);
    for (const num of [703, 704, 705]) {
      gh.feedback.set(`org/anima#${num}`, { headSha: num === 705 ? HEAD2 : HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    }
    const deps = {
      queue,
      github: gh,
      repos: ["org/anima"],
      reviewRepos: ["org/anima"],
      reviewNotBefore: cutoff,
      reviewAssignee: "lane-bot",
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" },
      reviewers: [{ agent: "carin", login: "carin-bot" }],
      requiredReviews: 1,
    } as never;

    await scanWorkOrders(deps);
    const open = queue.list({ kind: "review", state: "open" });
    expect(open.map((o) => o.prNumber)).toEqual([705]);

    // Unassigning lane-bot drops the open review order on #705 cleanly.
    gh.prs.set("org/anima", [
      {
        repo: "org/anima",
        number: 705,
        headSha: HEAD2,
        authorLogin: "finn-bot",
        state: "open",
        merged: false,
        createdAt: "2026-12-18T02:00:00Z",
        assignees: [],
      },
    ]);
    const afterUnassign = await scanWorkOrders(deps);
    expect(afterUnassign.dropped.some((o) => o.prNumber === 705)).toBe(true);
    expect(queue.list({ kind: "review", state: "open" })).toHaveLength(0);
  });

  test("retires closed and out-of-scope review orders for repos excluded from a narrower reviewRepos subset (#935)", async () => {
    const staleClosed = queue.enqueue({ kind: "review", repo: "org/b", prNumber: 801, prHead: HEAD1 }).order;
    const staleOpen = queue.enqueue({ kind: "review", repo: "org/b", prNumber: 802, prHead: HEAD2 }).order;
    const staleClaimed = queue.enqueue({ kind: "review", repo: "org/b", prNumber: 803, prHead: HEAD1 }).order;
    expect(queue.claim(staleClaimed.orderId, "carin", "review").ok).toBe(true);

    // On org/b, #801 is closed, #802 is still open, and #803 was closed too while claimed.
    gh.prs.set("org/anima", []);
    gh.prs.set("org/b", [
      { repo: "org/b", number: 802, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false },
    ]);
    gh.feedback.set("org/b#802", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });

    const res = await scanWorkOrders({
      queue,
      github: gh,
      repos: ["org/anima", "org/b"],
      reviewRepos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" },
      reviewers: [{ agent: "carin", login: "carin-bot" }],
    });

    expect(res.dropped.some((o) => o.orderId === staleClosed.orderId)).toBe(true);
    expect(res.dropped.some((o) => o.orderId === staleOpen.orderId)).toBe(true);
    expect(res.dropped.some((o) => o.orderId === staleClaimed.orderId)).toBe(true);
    expect(queue.list({ kind: "review", repo: "org/b", state: ["open", "claimed"] })).toHaveLength(0);
  });
});

describe("repeated worker question (#1130)", () => {
  const dropWith = (issue: number, question: string) => {
    const enq = queue.enqueue({ kind: "implement", repo: "org/anima", issue, assignee: null, priority: 0, reviewRound: 0 });
    queue.drop(enq.order.orderId, `dropped: needs a person: ${question}`);
  };
  const scan = () => scanWorkOrders({
    queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]),
  } as never);

  test("two drops with the same question stop new implement orders and flag the issue", async () => {
    gh.issues.set("org/anima", [{ repo: "org/anima", number: 7, labels: ["orca:approved"] }]);
    dropWith(7, "May I run rm?");
    dropWith(7, "may I run rm?");
    const res = await scan();
    expect(res.created).toHaveLength(0);
    expect(res.stalledIssues).toEqual([{ repo: "org/anima", issue: 7, question: "may I run rm?" }]);
  });

  test("a single drop, or different questions, still get a new order", async () => {
    gh.issues.set("org/anima", [{ repo: "org/anima", number: 7, labels: ["orca:approved"] }]);
    dropWith(7, "first question");
    dropWith(7, "another question");
    const res = await scan();
    expect(res.created).toHaveLength(1);
    expect(res.stalledIssues).toHaveLength(0);
  });

  test("a comment newer than both drops counts as an answer and unblocks the issue", async () => {
    dropWith(7, "May I run rm?");
    dropWith(7, "May I run rm?");
    const later = new Date(Date.now() + 60_000).toISOString();
    gh.issues.set("org/anima", [{ repo: "org/anima", number: 7, labels: ["orca:approved"], lastCommentAt: later }]);
    const res = await scan();
    expect(res.created).toHaveLength(1);
    expect(res.stalledIssues).toHaveLength(0);
  });
});

describe("transient GitHub read failures (#1129)", () => {
  const flaky = (failures: number, message: string) => {
    let calls = 0;
    const github: OrderScannerGitHub = {
      async listApprovedIssues() { return []; },
      async listOpenPrs() {
        return [{ repo: "org/anima", number: 31, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false }];
      },
      async readPrFeedback(repo: string, number: number): Promise<PrFeedbackSummary> {
        calls += 1;
        if (calls <= failures) throw new Error(message);
        return { headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 1, unresolvedComments: 0, reviewRound: 1 };
      },
    };
    return { github, calls: () => calls };
  };

  test("a transient read failure is retried and the scan completes with no error", async () => {
    const { github, calls } = flaky(1, 'gh api repos/org/anima/pulls/31 exited 1: Get "https://github.example/x": read tcp 10.0.0.1:1->1.2.3.4:443: read: connection reset by peer');
    const res = await scanWorkOrders({
      queue, github, repos: ["org/anima"], knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" }, readRetryBackoffMs: 1,
    });
    expect(res.errors).toEqual([]);
    expect(calls()).toBe(2);
    expect(res.created.map((o) => o.prNumber)).toEqual([31]);
  });

  test("a truncated JSON body is a transient read failure too", async () => {
    const { github, calls } = flaky(1, "gh api repos/org/anima/pulls/31/reviews?per_page=100 exited 1: unexpected end of JSON input");
    const res = await scanWorkOrders({
      queue, github, repos: ["org/anima"], knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" }, readRetryBackoffMs: 1,
    });
    expect(res.errors).toEqual([]);
    expect(calls()).toBe(2);
  });

  test("a transient failure that outlasts the retries is still reported as a scan error", async () => {
    const { github, calls } = flaky(10, "gh api repos/org/anima/pulls/31 exited 1: gh: HTTP 503");
    const res = await scanWorkOrders({
      queue, github, repos: ["org/anima"], knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" }, readRetryBackoffMs: 1,
    });
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toContain("readPrFeedback(org/anima#31)");
    expect(calls()).toBe(3);
  });

  test("a non-transient read failure is not retried", async () => {
    const { github, calls } = flaky(10, "gh api repos/org/anima/pulls/31 exited 1: gh: Not Found (HTTP 404)");
    const res = await scanWorkOrders({
      queue, github, repos: ["org/anima"], knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" }, readRetryBackoffMs: 1,
    });
    expect(res.errors).toHaveLength(1);
    expect(calls()).toBe(1);
  });
});

describe("scanner read retry laws (gdp-wired)", () => {
  const check = (file: string) => {
    const run = Bun.spawnSync([join("node_modules", ".bin", "gdp-wired"), "check", "--no-propose", file], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };

  test("the real retry rule proves all three laws", () => {
    const res = check("src/work/scan-retry-rules.ts");
    expect(res.out).toContain("3 of 3 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test("negative control: a non-transient retry and an unbounded retry are refused", () => {
    const res = check("test/fixtures/gdp/scan-retry-broken.ts");
    expect(res.out).toContain("2 broken");
    expect(res.code).toBe(1);
  }, 60_000);
});

describe("empty-diff head (#1535)", () => {
  test("a head whose review order ended with no changed files gets no new review order; a new head does", async () => {
    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 701, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false, labels: [] },
    ]);
    gh.feedback.set("org/anima#701", { headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    const deps = {
      queue,
      github: gh,
      repos: ["org/anima"],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn", "carin-bot": "carin", "samus-bot": "samus" },
      reviewers: [
        { agent: "carin", login: "carin-bot" },
        { agent: "samus", login: "samus-bot" },
      ],
      requiredReviews: 2,
    } as never;
    await scanWorkOrders(deps);
    const orders = queue.list({ kind: "review" }).filter((o) => o.prNumber === 701);
    expect(orders).toHaveLength(2);
    for (const o of orders) queue.drop(o.orderId, `dropped: review ${EMPTY_DIFF_REASON}`);
    expect(queue.reviewEmptyDiffHeld({ repo: "org/anima", prNumber: 701, prHead: HEAD1 })).toBe(true);

    const again = await scanWorkOrders(deps);
    expect(again.created.filter((o) => o.kind === "review")).toHaveLength(0);
    expect(queue.list({ kind: "review" }).filter((o) => o.prNumber === 701)).toHaveLength(2);

    gh.prs.set("org/anima", [
      { repo: "org/anima", number: 701, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false, labels: [] },
    ]);
    gh.feedback.set("org/anima#701", { headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 });
    const next = await scanWorkOrders(deps);
    expect(next.created.filter((o) => o.kind === "review").length).toBeGreaterThan(0);
  });
});
