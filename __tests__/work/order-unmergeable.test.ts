import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghOrderScannerGitHub } from "../../src/work/gh-adapter";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { buildPullOrderPrompt } from "../../src/work/order-production";
import {
  scanWorkOrders,
  type ApprovedIssueCandidate,
  type OpenPrCandidate,
  type OrderScannerGitHub,
  type PrFeedbackSummary,
} from "../../src/work/order-scanner";

// A pull request the reviewers approved but that cannot merge (it conflicts with its base, or carries unresolved
// threads) must get an order for its author. Before this, only a standing change request or an unresolved thread
// produced a resolve-review order, so an approved pull request that conflicted with master sat forever.

const HEAD = "a".repeat(40);

class FakeGitHub implements OrderScannerGitHub {
  prs: OpenPrCandidate[] = [];
  feedback = new Map<number, PrFeedbackSummary>();
  async listApprovedIssues(): Promise<ApprovedIssueCandidate[]> { return []; }
  async listOpenPrs(): Promise<OpenPrCandidate[]> { return this.prs; }
  async readPrFeedback(_repo: string, number: number): Promise<PrFeedbackSummary> {
    const found = this.feedback.get(number);
    if (!found) throw new Error("no feedback");
    return found;
  }
}

let dir: string;
let queue: WorkOrderQueue;
let gh: FakeGitHub;

function pr(number: number): OpenPrCandidate {
  return { repo: "org/anima", number, headSha: HEAD, authorLogin: "finn-bot", state: "open", merged: false };
}
function feedback(over: Partial<PrFeedbackSummary>): PrFeedbackSummary {
  return { headSha: HEAD, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0, ...over };
}
const scan = () => scanWorkOrders({ queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]), actorToAgent: { "finn-bot": "finn" } });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-unmergeable-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"));
  gh = new FakeGitHub();
});
afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("orders for a pull request that cannot merge", () => {
  test("a conflicting pull request with no review feedback gets one resolve-review order for its author", async () => {
    gh.prs = [pr(7)];
    gh.feedback.set(7, feedback({ conflicting: true, reviewRound: 1 }));
    const first = await scan();
    expect(first.created.map((o) => ({ kind: o.kind, pr: o.prNumber, assignee: o.assignee, head: o.prHead }))).toEqual([
      { kind: "resolve-review", pr: 7, assignee: "finn", head: HEAD },
    ]);
    const second = await scan();
    expect(second.created).toEqual([]);
    expect(second.skippedDuplicates).toBe(1);
  });

  test("a clean pull request (no conflict, no feedback) still gets one check order (#1135)", async () => {
    gh.prs = [pr(8)];
    gh.feedback.set(8, feedback({ conflicting: false }));
    const first = await scan();
    expect(first.created.map((o) => ({ kind: o.kind, pr: o.prNumber, assignee: o.assignee }))).toEqual([
      { kind: "resolve-review", pr: 8, assignee: "finn" },
    ]);
    // A second scan does not create another one while the check order is active.
    gh.feedback.set(8, feedback({}));
    expect((await scan()).created).toEqual([]);
  });

  test("the gh adapter reports a pull request as conflicting only when GitHub says mergeable is false", async () => {
    const run = (mergeable: boolean | null) => ghOrderScannerGitHub(async (args) => {
      if (args[1] === "repos/org/anima/pulls/9") {
        return JSON.stringify({
          number: 9, state: "open", html_url: "https://example.invalid/9", mergeable,
          head: { sha: HEAD, ref: "finn/9" }, base: { ref: "master", repo: { full_name: "org/anima" } },
          body: "", user: { login: "finn-bot" },
        });
      }
      if (args[1]?.startsWith("repos/org/anima/pulls/9/reviews")) return JSON.stringify([]);
      if (args[0] === "api" && args[1] === "graphql") {
        return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
      }
      if (args[0] === "pr" && args[1] === "view") {
        return JSON.stringify({ statusCheckRollup: [] });
      }
      throw new Error("unexpected gh args: " + args.join(" "));
    }).readPrFeedback("org/anima", 9);
    const conflicting = await run(false);
    expect(conflicting.conflicting).toBe(true);
    expect(conflicting.reviewRound).toBe(1);
    expect((await run(true)).conflicting).toBeFalsy();
    expect((await run(null)).conflicting).toBeFalsy(); // not computed yet: never a reason to act
  });

  test("the order prompt tells the author to make the pull request mergeable, not only to answer a review", () => {
    const order = queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 7, prHead: HEAD, assignee: "finn" }).order;
    const prompt = buildPullOrderPrompt(order, {} as never, { tree: "/tree", branch: "finn/7" } as never);
    expect(prompt).toContain("mergeable");
    expect(prompt).toContain("unresolved review thread");
    expect(prompt).toContain("conflict");
  });
});
