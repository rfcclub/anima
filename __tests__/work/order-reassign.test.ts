import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrderDoneVerifier } from "../../src/work/order-production";
import { WorkOrderQueue } from "../../src/work/order-queue";
import {
  MAX_RESOLVE_ROUNDS,
  scanWorkOrders,
  type ApprovedIssueCandidate,
  type OpenPrCandidate,
  type OrderScannerGitHub,
  type PrFeedbackSummary,
} from "../../src/work/order-scanner";

// Rounds of a pull request (owner rules, 2026-12-18): an order that runs out of time is continued by the same agent and
// is not a round; a finished order that left the pull request unfixed is one round; an agent gets MAX_RESOLVE_ROUNDS
// of them, then the pull request goes to a different agent, and only when none is left is it flagged for a person.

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

test("a pull request gets five rounds, not two", () => {
  expect(MAX_RESOLVE_ROUNDS).toBe(5);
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
  test("is given another order each time the reviewer asks again, up to the cap", async () => {
    for (let i = 0; i < MAX_RESOLVE_ROUNDS; i++) {
      const created = await finishRound("finn", ["finn"]);
      expect(created.assignee).toBe("finn");
    }
    expect(queue.resolveReviewRoundsByAgent({ repo: "org/anima", prNumber: 5 })).toEqual({ finn: MAX_RESOLVE_ROUNDS });
  });

  test("hands the pull request to a different agent after the cap, excluding the one who ran out", async () => {
    for (let i = 0; i < MAX_RESOLVE_ROUNDS; i++) await finishRound("finn", ["finn", "rex"]);
    const res = await scan(["finn", "rex"]);
    expect(res.created).toHaveLength(1);
    expect(res.created[0]).toMatchObject({ kind: "resolve-review", prNumber: 5, assignee: null, excludedAgents: ["finn"] });
    expect(res.blocked).toEqual([]);
    expect(queue.pullAndClaim("finn")).toBeNull();
    expect(queue.pullAndClaim("rex")?.prNumber).toBe(5);
  });

  test("goes on to a third agent when the second also used up its rounds", async () => {
    const agents = ["finn", "rex", "sam"];
    for (let i = 0; i < MAX_RESOLVE_ROUNDS; i++) await finishRound("finn", agents);
    for (let i = 0; i < MAX_RESOLVE_ROUNDS; i++) await finishRound("rex", agents);
    const res = await scan(agents);
    expect(res.created[0]).toMatchObject({ assignee: null, excludedAgents: ["finn", "rex"] });
    expect(queue.pullAndClaim("sam")?.prNumber).toBe(5);
  });

  test("is flagged for a person only when no other agent is left", async () => {
    for (let i = 0; i < MAX_RESOLVE_ROUNDS; i++) await finishRound("finn", ["finn"]);
    const res = await scan(["finn"]);
    expect(res.created).toEqual([]);
    expect(res.blocked.map((b) => b.prNumber)).toEqual([5]);
  });

  test("is flagged for a person when no other agent is left even if the reviewer has not written again", async () => {
    for (let i = 0; i < MAX_RESOLVE_ROUNDS; i++) await finishRound("finn", ["finn"]);
    gh.feedback.set(5, fb(sha(step), { newestFeedbackAt: "2026-03-01T11:00:00Z" }));
    const res = await scan(["finn"]);
    expect(res.created).toEqual([]);
    expect(res.blocked.map((b) => b.prNumber)).toEqual([5]);
  });

  test("waits for the re-review, without being flagged, when another agent is left", async () => {
    for (let i = 0; i < MAX_RESOLVE_ROUNDS; i++) await finishRound("finn", ["finn", "rex"]);
    gh.feedback.set(5, fb(sha(step), { newestFeedbackAt: "2026-03-01T11:00:00Z" }));
    const res = await scan(["finn", "rex"]);
    expect(res.created).toEqual([]);
    expect(res.blocked).toEqual([]);
  });

  test("waits, without being flagged, when nothing new was written since the order finished", async () => {
    await finishRound("finn", ["finn"]);
    gh.feedback.set(5, fb(sha(step), { newestFeedbackAt: "2026-03-01T11:00:00Z" }));
    const res = await scan();
    expect(res.created).toEqual([]);
    expect(res.blocked).toEqual([]);
  });
});

test("a pull request labelled hold gets no order", async () => {
  gh.prs = [pr(sha(0), ["hold"])];
  const res = await scan();
  expect(res.created).toEqual([]);
  expect(res.blocked).toEqual([]);
});

test("a pull request labelled hold is not flagged either when its only agent used up the rounds", async () => {
  for (let i = 0; i < MAX_RESOLVE_ROUNDS; i++) await finishRound("finn", ["finn"]);
  gh.prs = [pr(sha(step), ["hold"])];
  const res = await scan(["finn"]);
  expect(res.created).toEqual([]);
  expect(res.blocked).toEqual([]);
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
