import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrderDoneVerifier } from "../../src/work/order-production";
import { WorkOrderQueue } from "../../src/work/order-queue";
import {
  scanWorkOrders,
  type ApprovedIssueCandidate,
  type OpenPrCandidate,
  type OrderScannerGitHub,
  type PrFeedbackSummary,
} from "../../src/work/order-scanner";

// PR check loop (owner rules, 2026-12-20, #1135): every open pull request keeps one check order, each round queues the
// next check at the tail for the pull request's author agent, there is no per-agent round cap, and no pull request is
// flagged for a person by the scan.

const DONE_AT = "2026-03-01T12:00:00.000Z";
const sha = (n: number) => String(n % 10).repeat(40);
const later = (n: number) => `2026-03-01T${String(13 + n).padStart(2, "0")}:00:00Z`;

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
let step = 0;

const pr = (headSha: string, labels?: string[]): OpenPrCandidate =>
  ({ repo: "org/anima", number: 5, headSha, authorLogin: "finn-bot", state: "open", merged: false, ...(labels ? { labels } : {}) });
const fb = (headSha: string, over: Partial<PrFeedbackSummary> = {}): PrFeedbackSummary =>
  ({ headSha, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 1, unresolvedComments: 0, reviewRound: 1, ...over });
const scan = (agents = ["finn"]) => scanWorkOrders({
  queue, github: gh, repos: ["org/anima"], knownAgents: new Set(agents), actorToAgent: { "finn-bot": "finn" },
});

/** The reviewer asks again on a new head. */
function askAgain() {
  step += 1;
  gh.prs = [pr(sha(step))];
  gh.feedback.set(5, fb(sha(step), { newestFeedbackAt: later(step) }));
}

/** One scan, the agent claims the order and finishes it with a new head, and the reviewer asks again. */
async function finishRound(agent: string, agents: string[]) {
  const res = await scan(agents);
  expect(res.created).toHaveLength(1);
  const claimed = queue.pullAndClaim(agent)!;
  expect(claimed).not.toBeNull();
  expect(queue.complete(claimed.orderId, agent, { prNumber: 5, prHead: sha(step + 1) }).ok).toBe(true);
  askAgain();
  return res.created[0]!;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-reassign-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"), { now: () => Date.parse(DONE_AT) });
  gh = new FakeGitHub();
  step = 0;
  gh.prs = [pr(sha(0))];
  gh.feedback.set(5, fb(sha(0)));
});
afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("an order that runs out of time", () => {
  test("is continued by the same agent and is not a round", async () => {
    await scan();
    const first = queue.pullAndClaim("finn")!;
    for (let i = 0; i < 3; i++) {
      const handed = queue.handoff(i === 0 ? first.orderId : queue.pullAndClaim("finn")!.orderId, "finn", "out of time");
      expect(handed.ok).toBe(true);
    }
    expect(queue.resolveReviewRoundsByAgent({ repo: "org/anima", prNumber: 5 })).toEqual({});
    const open = queue.list({ state: ["open"], kind: "resolve-review" });
    expect(open.map((o) => o.assignee)).toEqual(["finn"]);
  });
});

describe("an agent that finished an order that did not fix the pull request", () => {
  test("is given another check order each time, always assigned to the pull request author agent", async () => {
    for (let i = 1; i <= 6; i++) {
      const created = await finishRound("finn", ["finn", "rex"]);
      expect(created.assignee).toBe("finn");
      expect(created.reviewRound).toBe(i);
    }
    const next = await scan(["finn", "rex"]);
    expect(next.created).toHaveLength(1);
    expect(next.created[0]!.assignee).toBe("finn");
  });

  test("is never flagged for a person, however many rounds ran (#1135)", async () => {
    for (let i = 0; i < 8; i++) await finishRound("finn", ["finn"]);
    const res = await scan(["finn"]);
    expect(res.created).toHaveLength(1);
    expect(res.blocked).toEqual([]);
  });

  test("gets the next check order even when the reviewer has not written again", async () => {
    await finishRound("finn", ["finn"]);
    gh.feedback.set(5, fb(sha(step), { newestFeedbackAt: "2026-03-01T11:00:00Z" }));
    const res = await scan();
    expect(res.created).toHaveLength(1);
    expect(res.created[0]).toMatchObject({ kind: "resolve-review", prNumber: 5, assignee: "finn", reviewRound: 2 });
    expect(res.blocked).toEqual([]);
  });
});

test("a pull request labelled hold gets no order", async () => {
  gh.prs = [pr(sha(0), ["hold"])];
  const res = await scan();
  expect(res.created).toEqual([]);
  expect(res.blocked).toEqual([]);
});

test("a pull request labelled hold gets no order even after rounds", async () => {
  for (let i = 0; i < 6; i++) await finishRound("finn", ["finn"]);
  gh.prs = [pr(sha(step), ["hold"])];
  const res = await scan(["finn"]);
  expect(res.created).toEqual([]);
  expect(res.blocked).toEqual([]);
});

test("an open check order is withdrawn when the pull request becomes held", async () => {
  const first = await scan(["finn"]);
  expect(first.created).toHaveLength(1);
  gh.prs = [pr(sha(0), ["hold"])];
  const res = await scan(["finn"]);
  expect(res.created).toEqual([]);
  expect(res.dropped.map((o) => o.orderId)).toContain(first.created[0]!.orderId);
  expect(queue.list({ kind: "resolve-review", state: ["open", "claimed"] })).toEqual([]);
});

describe("an order handed to a different agent", () => {
  const verify = createOrderDoneVerifier({
    listOpenPrs: async () => [],
    readPrFeedback: async () => fb(sha(9), { changeRequests: 0, authorLogin: "finn-bot" }),
    authorActorByAgent: { finn: "finn-bot", rex: "rex-bot" },
  });
  const done = (over: Record<string, unknown>) => verify({
    order: { kind: "resolve-review", repo: "org/anima", prNumber: 5, prHead: sha(1), assignee: "rex", excludedAgents: [], ...over } as never,
    workspace: { branch: "b" } as never,
    outcome: { status: "done" },
  });

  test("is done when the head moved, although the pull request is another agent's", async () => {
    expect(await done({ excludedAgents: ["finn"] })).toMatchObject({ ok: true });
  });

  test("an exclusion that does not name the pull request's author agent is not a handover", async () => {
    expect(await done({ excludedAgents: ["sam"] })).toEqual({ ok: false, reason: expect.stringContaining("does not match order assignee") });
  });

  test("an order that was not handed over still has to match the pull request's author", async () => {
    expect(await done({})).toEqual({ ok: false, reason: expect.stringContaining("does not match order assignee") });
  });
});
