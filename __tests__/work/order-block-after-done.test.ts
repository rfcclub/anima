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

// An order is a working prompt for one agent. When the agent finished it (pushed a new head) and the pull request is
// still being asked to change on that new head, the attempt failed: the lane flags the pull request and blocks it
// for a person. It does not hand the pull request to another order with a fresh allowance.

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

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

const pr = (number: number, headSha: string): OpenPrCandidate => ({ repo: "org/anima", number, headSha, authorLogin: "finn-bot", state: "open", merged: false });
const fb = (headSha: string, over: Partial<PrFeedbackSummary> = {}): PrFeedbackSummary =>
  ({ headSha, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 1, unresolvedComments: 0, reviewRound: 1, ...over });
const scan = () => scanWorkOrders({ queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]), actorToAgent: { "finn-bot": "finn" } });

async function finishFirstOrder(number: number) {
  gh.prs = [pr(number, OLD)];
  gh.feedback.set(number, fb(OLD));
  const first = await scan();
  expect(first.created).toHaveLength(1);
  const claimed = queue.pullAndClaim("finn");
  expect(claimed?.prNumber).toBe(number);
  expect(queue.complete(claimed!.orderId, "finn", { prNumber: number, prHead: NEW }).ok).toBe(true);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-block-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"));
  gh = new FakeGitHub();
});
afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a finished order that did not fix the pull request", () => {
  test("a still-failing new head gets no second order and is reported as blocked", async () => {
    await finishFirstOrder(5);
    gh.prs = [pr(5, NEW)];
    gh.feedback.set(5, fb(NEW)); // the reviewer asks again on the new head
    const res = await scan();
    expect(res.created).toEqual([]);
    expect(res.blocked.map((b) => ({ repo: b.repo, pr: b.prNumber }))).toEqual([{ repo: "org/anima", pr: 5 }]);
    expect(queue.list({ state: ["open", "claimed"] })).toEqual([]);
  });

  test("a pull request whose new head is clean gets nothing and is not reported as blocked", async () => {
    await finishFirstOrder(6);
    gh.prs = [pr(6, NEW)];
    gh.feedback.set(6, fb(NEW, { changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }));
    const res = await scan();
    expect(res.created).toEqual([]);
    expect(res.blocked).toEqual([]);
  });

  test("another pull request is unaffected by a blocked one", async () => {
    await finishFirstOrder(7);
    gh.prs = [pr(7, NEW), pr(8, OLD)];
    gh.feedback.set(7, fb(NEW));
    gh.feedback.set(8, fb(OLD));
    const res = await scan();
    expect(res.created.map((o) => o.prNumber)).toEqual([8]);
    expect(res.blocked.map((b) => b.prNumber)).toEqual([7]);
  });
});
