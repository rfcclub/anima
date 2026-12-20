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

// PR check loop (#1135, owner 2026-12-20): an open pull request keeps exactly one active check order. When an order
// finished, the next check order is queued (round + 1) whether or not the reviewer wrote again; nothing is flagged
// for a person by the scan.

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
  test("a new head with no new feedback gets the next check order in the queue", async () => {
    await finishFirstOrder(5);
    gh.prs = [pr(5, NEW)];
    gh.feedback.set(5, fb(NEW)); // the reviewer asks again on the new head
    const res = await scan();
    expect(res.created.map((o) => ({ pr: o.prNumber, head: o.prHead, round: o.reviewRound, assignee: o.assignee }))).toEqual([
      { pr: 5, head: NEW, round: 2, assignee: "finn" },
    ]);
    expect(res.blocked).toEqual([]);
    expect(queue.list({ state: ["open", "claimed"] })).toHaveLength(1);
  });

  test("a pull request whose new head is clean still gets its next check order and is not flagged", async () => {
    await finishFirstOrder(6);
    gh.prs = [pr(6, NEW)];
    gh.feedback.set(6, fb(NEW, { changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }));
    const res = await scan();
    expect(res.created.map((o) => o.prNumber)).toEqual([6]);
    expect(res.blocked).toEqual([]);
  });

  test("another pull request is unaffected by one that is waiting", async () => {
    await finishFirstOrder(7);
    gh.prs = [pr(7, NEW), pr(8, OLD)];
    gh.feedback.set(7, fb(NEW));
    gh.feedback.set(8, fb(OLD));
    const res = await scan();
    expect(res.created.map((o) => o.prNumber).sort()).toEqual([7, 8]);
    expect(res.blocked).toEqual([]);
  });
});
