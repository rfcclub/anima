import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghOrderScannerGitHub } from "../../src/work/gh-adapter";
import { createOrderDoneVerifier } from "../../src/work/order-production";
import { WorkOrderQueue } from "../../src/work/order-queue";
import {
  scanWorkOrders,
  type ApprovedIssueCandidate,
  type OpenPrCandidate,
  type OrderScannerGitHub,
  type PrFeedbackSummary,
} from "../../src/work/order-scanner";

// A finished order blocks its pull request only while the feedback it was given is all there is. A review or thread
// comment written after the order finished, or a conflict with the base, is a new round and gets a new order.

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const DONE_AT = "2026-03-01T12:00:00.000Z";

class FakeGitHub implements OrderScannerGitHub {
  prs: OpenPrCandidate[] = [];
  feedback = new Map<number, PrFeedbackSummary>();
  async listApprovedIssues(): Promise<ApprovedIssueCandidate[]> { return []; }
  async listOpenPrs(): Promise<OpenPrCandidate[]> { return this.prs; }
  async readPrFeedback(_repo: string, number: number): Promise<PrFeedbackSummary> { return this.feedback.get(number)!; }
}

let dir: string;
let queue: WorkOrderQueue;
let gh: FakeGitHub;

const pr = (headSha: string): OpenPrCandidate => ({ repo: "org/anima", number: 5, headSha, authorLogin: "finn-bot", state: "open", merged: false });
const fb = (headSha: string, over: Partial<PrFeedbackSummary> = {}): PrFeedbackSummary =>
  ({ headSha, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 1, unresolvedComments: 0, reviewRound: 1, ...over });
const scan = () => scanWorkOrders({ queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]), actorToAgent: { "finn-bot": "finn" } });

async function finishFirstOrder() {
  gh.prs = [pr(OLD)];
  gh.feedback.set(5, fb(OLD));
  await scan();
  const claimed = queue.pullAndClaim("finn")!;
  expect(queue.complete(claimed.orderId, "finn", { prNumber: 5, prHead: NEW }).ok).toBe(true);
  gh.prs = [pr(NEW)];
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-round-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"), { now: () => Date.parse(DONE_AT) });
  gh = new FakeGitHub();
});
afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a new review round after a finished order", () => {
  test("feedback written after the order finished gets a new order", async () => {
    await finishFirstOrder();
    gh.feedback.set(5, fb(NEW, { newestFeedbackAt: "2026-03-01T13:00:00Z" }));
    const res = await scan();
    expect(res.created.map((o) => o.prNumber)).toEqual([5]);
    expect(res.blocked).toEqual([]);
  });

  test("feedback older than the finished order stays blocked", async () => {
    await finishFirstOrder();
    gh.feedback.set(5, fb(NEW, { newestFeedbackAt: "2026-03-01T11:00:00Z" }));
    const res = await scan();
    expect(res.created).toEqual([]);
    expect(res.blocked.map((b) => b.prNumber)).toEqual([5]);
  });

  test("a conflict with the base gets a new order even with no new feedback", async () => {
    await finishFirstOrder();
    gh.feedback.set(5, fb(NEW, { changeRequests: 0, conflicting: true }));
    const res = await scan();
    expect(res.created.map((o) => o.prNumber)).toEqual([5]);
  });
});

test("a resolve-review order is not done while the pull request conflicts with its base", async () => {
  const verify = createOrderDoneVerifier({
    listOpenPrs: async () => [],
    readPrFeedback: async () => fb(NEW, { changeRequests: 0, conflicting: true }),
  });
  const res = await verify({
    order: { kind: "resolve-review", repo: "org/anima", prNumber: 5, prHead: OLD, assignee: "finn" } as never,
    workspace: { branch: "b" } as never,
    outcome: { status: "done" },
  });
  expect(res).toEqual({ ok: false, reason: expect.stringContaining("conflicts with its base") });
});

describe("gh adapter feedback", () => {
  const thread = (at: string, resolved = false) => ({
    isResolved: resolved, path: "a.ts", line: 1,
    comments: { nodes: [{ body: "x", author: { login: "cleo-bot" } }] },
    latest: { nodes: [{ createdAt: at, author: { login: "cleo-bot" } }] },
  });
  const run = (pages: unknown[][]) => async (args: string[]) => {
    if (args[1] === "repos/org/anima/pulls/5") {
      return JSON.stringify({ number: 5, state: "open", html_url: "", head: { sha: NEW, ref: "b" }, base: { ref: "master", repo: { full_name: "org/anima" } }, body: "", user: { login: "finn-bot" } });
    }
    if (args[1]?.startsWith("repos/org/anima/pulls/5/reviews")) {
      return JSON.stringify([{ id: 1, state: "CHANGES_REQUESTED", commit_id: NEW, submitted_at: "2026-03-01T09:00:00Z", user: { login: "cleo-bot", type: "Bot" }, html_url: "" }]);
    }
    if (args[1] === "graphql") {
      const page = args.some((a) => a.startsWith("cursor=")) ? 1 : 0;
      return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: page + 1 < pages.length, endCursor: "c1" }, nodes: pages[page] } } } } });
    }
    throw new Error("unexpected gh args: " + args.join(" "));
  };

  test("reports the newest review or open-thread comment, across pages", async () => {
    const adapter = ghOrderScannerGitHub(run([[thread("2026-03-01T10:00:00Z")], [thread("2026-03-01T14:00:00Z"), thread("2026-03-01T20:00:00Z", true)]]), { reviewerLogins: ["cleo-bot"] });
    const feedback = await adapter.readPrFeedback("org/anima", 5);
    expect(feedback.unresolvedComments).toBe(2);
    expect(feedback.newestFeedbackAt).toBe("2026-03-01T14:00:00.000Z");
  });
});
