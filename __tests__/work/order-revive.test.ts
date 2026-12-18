import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOrderQueue } from "../../src/work/order-queue";
import {
  REVIVE_AFTER_MS,
  scanWorkOrders,
  type ApprovedIssueCandidate,
  type OpenPrCandidate,
  type OrderScannerGitHub,
  type PrFeedbackSummary,
} from "../../src/work/order-scanner";

// Heads are unique per test: the scanner caches commit dates by head.
let HEAD = "c".repeat(40);
let headCounter = 0;
const NOW = Date.parse("2026-12-18T12:00:00Z");

class FakeGitHub implements OrderScannerGitHub {
  committedAt: string | null = null;
  feedback: PrFeedbackSummary = fb();
  author = "finn-bot";
  async listApprovedIssues(): Promise<ApprovedIssueCandidate[]> { return []; }
  async listOpenPrs(): Promise<OpenPrCandidate[]> {
    return [{ repo: "org/anima", number: 9, headSha: HEAD, authorLogin: this.author, state: "open", merged: false }];
  }
  async readPrFeedback(): Promise<PrFeedbackSummary> { return { ...this.feedback, authorLogin: this.author }; }
  async readHeadCommittedAt(): Promise<string | null> { return this.committedAt; }
}

function fb(over: Partial<PrFeedbackSummary> = {}): PrFeedbackSummary {
  return { headSha: HEAD, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 1, unresolvedComments: 0, reviewRound: 1, ...over };
}

let dir: string;
let queue: WorkOrderQueue;
let gh: FakeGitHub;
const scan = (extra: Record<string, unknown> = {}) =>
  scanWorkOrders({
    queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn", "rex"]),
    actorToAgent: { "finn-bot": "finn" }, now: () => NOW, ...extra,
  });
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function endRound() {
  const order = queue.pullAndClaim("finn")!;
  expect(queue.complete(order.orderId, "finn", { prNumber: 9, prHead: HEAD }).ok).toBe(true);
}

// Exhaust both resolve rounds on HEAD, each for a distinct review round.
async function exhaust() {
  for (const round of [1, 2]) {
    gh.feedback = fb({ reviewRound: round, newestFeedbackAt: new Date(Date.now() + round * 3_600_000).toISOString() });
    const res = await scan();
    expect(res.created).toHaveLength(1);
    endRound();
  }
}

beforeEach(() => {
  HEAD = (++headCounter).toString(16).padStart(40, "c");
  dir = mkdtempSync(join(tmpdir(), "anima-order-revive-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"));
  gh = new FakeGitHub();
});
afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("revive order for an exhausted pull request", () => {
  test("an old head earns exactly one revive order", async () => {
    await exhaust();
    gh.committedAt = ago(REVIVE_AFTER_MS + 1000);
    const first = await scan();
    expect(first.created).toHaveLength(1);
    expect(first.blocked).toEqual([]);
    const again = await scan();
    expect(again.created).toEqual([]);
    endRound();
    const after = await scan();
    expect(after.created).toEqual([]);
    expect(after.blocked.map((b) => b.prNumber)).toEqual([9]);
    expect(after.blocked[0]!.ageMs).toBe(REVIVE_AFTER_MS + 1000);
  });

  test("a young head gets no revive order and is blocked with its age", async () => {
    await exhaust();
    gh.committedAt = ago(1000);
    const res = await scan();
    expect(res.created).toEqual([]);
    expect(res.blocked).toEqual([{ repo: "org/anima", prNumber: 9, headSha: HEAD, ageMs: 1000 }]);
  });

  test("an unreadable head date is blocked without a revive order", async () => {
    await exhaust();
    gh.committedAt = null;
    const res = await scan();
    expect(res.created).toEqual([]);
    expect(res.blocked).toHaveLength(1);
  });

  test("no blocker means no order", async () => {
    await exhaust();
    gh.committedAt = ago(REVIVE_AFTER_MS * 2);
    gh.feedback = fb({ changeRequests: 0, reviewRound: 0 });
    const res = await scan();
    expect(res.created).toEqual([]);
    expect(res.blocked).toEqual([]);
  });
});

describe("fallback agent", () => {
  test("an unmapped author gets the fallback agent when configured", async () => {
    gh.author = "stranger";
    const res = await scan({ fallbackAgent: "rex" });
    expect(res.created.map((o) => o.assignee)).toEqual(["rex"]);
  });

  test("without a fallback an unmapped author gets nothing", async () => {
    gh.author = "stranger";
    const res = await scan();
    expect(res.created).toEqual([]);
  });
});
